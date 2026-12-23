/**
 * Desktop-only outbound MCP connectors (local stdio & remote HTTP/OAuth)
 * (P11-8, `docs/engineering/DESKTOP_AGENTS.md §5.2`).
 *
 * - Local stdio connectors run with ambient credential stripping (ZeroCanvas OAuth tokens
 *   and unrelated provider API keys are removed from `env`), bounded startup timeouts, and
 *   owned process-tree cleanup on disconnect or app exit.
 * - Remote HTTP/OAuth connectors use loopback OAuth 2.1 + PKCE S256 with tokens stored
 *   locally (`0o600`), never uploaded to ZeroCanvas Cloud.
 * - `getActiveConnectorSnapshot()` snapshots enabled, connected connectors for new sessions
 *   so running threads keep a stable connector set.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type DesktopMcpConnectorConfig,
  type DesktopMcpConnectorStatus,
  type DesktopMcpConnectorsSnapshot,
  type DesktopMcpConnectorUpsertRequest,
  desktopMcpConnectorConfigSchema,
  desktopMcpConnectorStatusSchema,
  desktopMcpConnectorsSnapshotSchema,
  desktopMcpConnectorUpsertRequestSchema,
} from "@zerocanvas/protocol";
import { buildSpawnTarget } from "../providers/probe.ts";
import { terminateProcessTree } from "../providers/process-tree.ts";
import type { ExternalMcpServerDescriptor } from "../providers/types.ts";
import { AMBIENT_PROVIDER_CREDENTIAL_VARS, sanitizeUsageDetail } from "../usage/credentials.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** ZeroCanvas-internal and desktop-bridge secrets stripped from every outbound stdio connector. */
export const AMBIENT_ZEROCANVAS_SECRET_VARS = [
  "ZEROCANVAS_MCP_BEARER_TOKEN",
  "ZEROCANVAS_DESKTOP_TOKEN",
  "ZEROCANVAS_TOKEN",
  "ROOM_TOKEN_SECRET",
  "BETTER_AUTH_SECRET",
  "INTEGRATIONS_KEY",
] as const;

const AMBIENT_SECRET_NAME_PATTERN =
  /^(?:ZEROCANVAS_.*(?:TOKEN|SECRET|KEY)|.*(?:_API_KEY|_ACCESS_TOKEN|_REFRESH_TOKEN|_AUTH_TOKEN|_SECRET_KEY|_PRIVATE_KEY))$/i;

/**
 * Strips ZeroCanvas OAuth tokens, desktop bridge secrets, and unrelated provider API keys from
 * `baseEnv`, then applies explicit user-configured connector `env` overrides.
 */
export function stripAmbientCredentials(
  baseEnv: NodeJS.ProcessEnv,
  explicitEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const blocked = new Set<string>([
    ...AMBIENT_PROVIDER_CREDENTIAL_VARS,
    ...AMBIENT_ZEROCANVAS_SECRET_VARS,
  ]);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (blocked.has(key) || AMBIENT_SECRET_NAME_PATTERN.test(key)) {
      continue;
    }
    out[key] = value;
  }
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      out[key] = value;
    }
  }
  return out;
}

type StoredConnectorToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
};

type PendingConnectorOAuth = {
  connectorId: string;
  codeVerifier: string;
  redirectUri: string;
  expiresAtMs: number;
};

type StdioRuntimeHandle = {
  child: ChildProcess;
  stdoutBuffer: string;
  nextId: number;
  pending: Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
};

type ConnectorEntry = {
  config: DesktopMcpConnectorConfig;
  status: DesktopMcpConnectorStatus;
  stdio?: StdioRuntimeHandle;
};

export type McpConnectorManagerOptions = {
  /** Base environment used when spawning stdio connectors (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Optional local file path (`0o600`) for persisting connector OAuth tokens. */
  tokenStorePath?: string;
  /** Injectable fetch implementation for HTTP connectors and OAuth token exchanges. */
  fetchImpl?: typeof fetch;
};

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sha256Base64Url(input: string): string {
  return base64Url(createHash("sha256").update(input, "utf8").digest());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class McpConnectorManager {
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly tokenStorePath?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly entries = new Map<string, ConnectorEntry>();
  private readonly tokens = new Map<string, StoredConnectorToken>();
  private readonly pendingOAuth = new Map<string, PendingConnectorOAuth>();
  private updatedAt = new Date().toISOString();

  constructor(options: McpConnectorManagerOptions = {}) {
    this.baseEnv = options.baseEnv ?? process.env;
    this.tokenStorePath = options.tokenStorePath;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.loadTokensFromDisk();
  }

  upsertConnector(raw: DesktopMcpConnectorUpsertRequest): DesktopMcpConnectorStatus {
    const parsed = desktopMcpConnectorUpsertRequestSchema.parse(raw);
    const id = parsed.id ?? randomUUID();
    const config = desktopMcpConnectorConfigSchema.parse({ ...parsed, id });

    const existing = this.entries.get(id);
    if (existing?.stdio) {
      void this.teardownStdio(existing);
    }

    const token = this.tokens.get(id);
    const status = desktopMcpConnectorStatusSchema.parse({
      id: config.id,
      name: config.name,
      transport: config.transport,
      status: "disconnected",
      enabled: config.enabled,
      ...(config.transport === "http" && config.oauth ? { oauthConnected: Boolean(token) } : {}),
    });

    this.entries.set(id, { config, status });
    this.updatedAt = new Date().toISOString();
    return { ...status };
  }

  getConnectorStatus(id: string): DesktopMcpConnectorStatus | null {
    const entry = this.entries.get(id);
    return entry ? { ...entry.status } : null;
  }

  getSnapshot(): DesktopMcpConnectorsSnapshot {
    return desktopMcpConnectorsSnapshotSchema.parse({
      connectors: [...this.entries.values()].map((e) => ({ ...e.status })),
      updatedAt: this.updatedAt,
    });
  }

  async connect(id: string): Promise<DesktopMcpConnectorStatus> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`MCP connector "${id}" was not found.`);
    }
    if (!entry.config.enabled) {
      throw new Error(`MCP connector "${entry.config.name}" is disabled.`);
    }

    if (entry.config.transport === "stdio") {
      return this.connectStdio(entry);
    }
    return this.connectHttp(entry);
  }

  async disconnect(id: string): Promise<DesktopMcpConnectorStatus | null> {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.stdio) {
      await this.teardownStdio(entry);
    }
    entry.status = {
      ...entry.status,
      status: "disconnected",
      pid: undefined,
      connectedAt: undefined,
      error: undefined,
    };
    this.updatedAt = new Date().toISOString();
    return { ...entry.status };
  }

  async removeConnector(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry) return false;
    await this.disconnect(id);
    this.entries.delete(id);
    this.tokens.delete(id);
    this.saveTokensToDisk();
    this.updatedAt = new Date().toISOString();
    return true;
  }

  /**
   * Starts a loopback OAuth 2.1 + PKCE S256 authorization flow for a remote HTTP connector.
   */
  startOAuth(id: string, redirectUri: string): { authUrl: string; state: string } {
    const entry = this.entries.get(id);
    if (entry?.config.transport !== "http" || !entry.config.oauth) {
      throw new Error(`HTTP OAuth connector "${id}" was not found.`);
    }
    const oauth = entry.config.oauth;
    const state = base64Url(randomBytes(24));
    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = sha256Base64Url(codeVerifier);

    this.pendingOAuth.set(state, {
      connectorId: id,
      codeVerifier,
      redirectUri,
      expiresAtMs: Date.now() + OAUTH_STATE_TTL_MS,
    });

    const url = new URL(oauth.authorizationUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", oauth.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (oauth.scopes && oauth.scopes.length > 0) {
      url.searchParams.set("scope", oauth.scopes.join(" "));
    }

    return { authUrl: url.toString(), state };
  }

  /**
   * Completes the loopback OAuth callback, exchanges the authorization code for tokens, and
   * persists them locally (`0o600`).
   */
  async handleOAuthCallback(state: string, code: string): Promise<DesktopMcpConnectorStatus> {
    const pending = this.pendingOAuth.get(state);
    if (!pending) {
      throw new Error("Unknown or expired OAuth state.");
    }
    this.pendingOAuth.delete(state);
    if (Date.now() > pending.expiresAtMs) {
      throw new Error("OAuth authorization state expired.");
    }

    const entry = this.entries.get(pending.connectorId);
    if (entry?.config.transport !== "http" || !entry.config.oauth) {
      throw new Error(`HTTP OAuth connector "${pending.connectorId}" no longer exists.`);
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: entry.config.oauth.clientId,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    });

    const response = await this.fetchImpl(entry.config.oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    if (!response.ok) {
      throw new Error(`OAuth token exchange failed with status ${response.status}.`);
    }
    const payload = asRecord(await response.json());
    const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
    if (!accessToken) {
      throw new Error("OAuth token response did not include an access_token.");
    }
    const expiresIn = typeof payload?.expires_in === "number" ? payload.expires_in : undefined;
    const token: StoredConnectorToken = {
      accessToken,
      ...(typeof payload?.refresh_token === "string"
        ? { refreshToken: payload.refresh_token }
        : {}),
      ...(expiresIn !== undefined
        ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
        : {}),
    };

    this.tokens.set(entry.config.id, token);
    this.saveTokensToDisk();
    entry.status = { ...entry.status, oauthConnected: true, error: undefined };
    this.updatedAt = new Date().toISOString();
    return { ...entry.status };
  }

  /**
   * Returns an immutable snapshot of all enabled & connected outbound connectors for attaching
   * to a newly started agent session. Running sessions keep their own snapshot.
   */
  getActiveConnectorSnapshot(): ExternalMcpServerDescriptor[] {
    const out: ExternalMcpServerDescriptor[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.config.enabled || entry.status.status !== "connected") continue;
      if (entry.config.transport === "stdio") {
        out.push({
          name: entry.config.name,
          transport: "stdio",
          command: entry.config.command,
          args: [...entry.config.args],
          ...(entry.config.cwd ? { cwd: entry.config.cwd } : {}),
          env: stripAmbientCredentials(this.baseEnv, entry.config.env),
        });
      } else {
        const headers: Record<string, string> = { ...(entry.config.headers ?? {}) };
        const token = this.tokens.get(entry.config.id);
        if (token) {
          headers.Authorization = `Bearer ${token.accessToken}`;
        }
        out.push({
          name: entry.config.name,
          transport: "http",
          url: entry.config.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        });
      }
    }
    return out;
  }

  /** Terminates all owned stdio connector process trees (called on app exit). */
  async stopAll(): Promise<void> {
    const terminated: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.stdio) {
        terminated.push(this.teardownStdio(entry));
      }
      entry.status = {
        ...entry.status,
        status: "disconnected",
        pid: undefined,
        connectedAt: undefined,
      };
    }
    this.updatedAt = new Date().toISOString();
    await Promise.all(terminated);
  }

  private async connectStdio(entry: ConnectorEntry): Promise<DesktopMcpConnectorStatus> {
    if (entry.config.transport !== "stdio") {
      throw new Error("Expected stdio connector.");
    }
    if (entry.stdio) {
      await this.teardownStdio(entry);
    }

    const startupTimeoutMs = entry.config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const childEnv = stripAmbientCredentials(this.baseEnv, entry.config.env);
    const target = buildSpawnTarget(
      entry.config.command,
      entry.config.args,
      process.platform,
      childEnv,
    );

    entry.status = { ...entry.status, status: "connecting", error: undefined };
    this.updatedAt = new Date().toISOString();

    const child = spawn(target.command, target.args, {
      cwd: entry.config.cwd,
      env: childEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const handle: StdioRuntimeHandle = {
      child,
      stdoutBuffer: "",
      nextId: 1,
      pending: new Map(),
    };
    entry.stdio = handle;

    child.stdout?.on("data", (chunk: Buffer) => {
      handle.stdoutBuffer += chunk.toString("utf8");
      let nl = handle.stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = handle.stdoutBuffer.slice(0, nl).trim();
        handle.stdoutBuffer = handle.stdoutBuffer.slice(nl + 1);
        if (line.length > 0) {
          this.handleStdioLine(handle, line);
        }
        nl = handle.stdoutBuffer.indexOf("\n");
      }
    });

    child.once("error", (err) => {
      this.failStdioPending(handle, new Error(`Connector spawn failed: ${err.message}`));
    });

    child.once("exit", (code) => {
      this.failStdioPending(
        handle,
        new Error(`Connector process exited unexpectedly (code=${code ?? "null"}).`),
      );
      if (entry.stdio === handle) {
        entry.stdio = undefined;
        if (entry.status.status === "connected") {
          entry.status = {
            ...entry.status,
            status: "disconnected",
            pid: undefined,
            connectedAt: undefined,
          };
          this.updatedAt = new Date().toISOString();
        }
      }
    });

    try {
      await this.sendStdioRequest(
        handle,
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "zerocanvas-desktop", version: "1.0.0" },
        },
        startupTimeoutMs,
      );
      this.writeStdioJson(handle, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      });
      const toolsResult = asRecord(
        await this.sendStdioRequest(handle, "tools/list", {}, startupTimeoutMs),
      );
      const toolCount = Array.isArray(toolsResult?.tools) ? toolsResult.tools.length : 0;

      entry.status = {
        ...entry.status,
        status: "connected",
        toolCount,
        pid: child.pid,
        connectedAt: new Date().toISOString(),
        error: undefined,
      };
      this.updatedAt = new Date().toISOString();
      return { ...entry.status };
    } catch (err) {
      await this.teardownStdio(entry);
      const msg = sanitizeUsageDetail(err instanceof Error ? err.message : String(err));
      entry.status = {
        ...entry.status,
        status: "error",
        pid: undefined,
        connectedAt: undefined,
        error: msg ?? "Failed to start local stdio MCP connector.",
      };
      this.updatedAt = new Date().toISOString();
      return { ...entry.status };
    }
  }

  private async connectHttp(entry: ConnectorEntry): Promise<DesktopMcpConnectorStatus> {
    if (entry.config.transport !== "http") {
      throw new Error("Expected HTTP connector.");
    }
    const timeoutMs = entry.config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const token = this.tokens.get(entry.config.id);
    if (entry.config.oauth && !token) {
      entry.status = {
        ...entry.status,
        status: "error",
        oauthConnected: false,
        error: "OAuth sign-in is required before connecting.",
      };
      this.updatedAt = new Date().toISOString();
      return { ...entry.status };
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...(entry.config.headers ?? {}),
    };
    if (token) {
      headers.Authorization = `Bearer ${token.accessToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const initRes = await this.fetchImpl(entry.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "zerocanvas-desktop", version: "1.0.0" },
          },
        }),
        signal: controller.signal,
      });
      if (!initRes.ok) {
        throw new Error(`HTTP MCP initialize returned status ${initRes.status}.`);
      }

      const toolsRes = await this.fetchImpl(entry.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        signal: controller.signal,
      });
      let toolCount = 0;
      if (toolsRes.ok) {
        const json = asRecord(await toolsRes.json());
        const result = asRecord(json?.result);
        if (Array.isArray(result?.tools)) {
          toolCount = result.tools.length;
        }
      }

      entry.status = {
        ...entry.status,
        status: "connected",
        toolCount,
        connectedAt: new Date().toISOString(),
        ...(entry.config.oauth ? { oauthConnected: true } : {}),
        error: undefined,
      };
      this.updatedAt = new Date().toISOString();
      return { ...entry.status };
    } catch (err) {
      const msg = sanitizeUsageDetail(err instanceof Error ? err.message : String(err));
      entry.status = {
        ...entry.status,
        status: "error",
        connectedAt: undefined,
        error: msg ?? "Failed to connect to remote HTTP MCP server.",
      };
      this.updatedAt = new Date().toISOString();
      return { ...entry.status };
    } finally {
      clearTimeout(timer);
    }
  }

  private teardownStdio(entry: ConnectorEntry): Promise<void> {
    const handle = entry.stdio;
    if (!handle) return Promise.resolve();
    entry.stdio = undefined;
    this.failStdioPending(handle, new Error("Connector disconnected."));
    const terminated = terminateProcessTree(handle.child);
    handle.child.stdin?.end();
    handle.child.stdout?.destroy();
    handle.child.stderr?.destroy();
    return terminated;
  }

  private handleStdioLine(handle: StdioRuntimeHandle, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const obj = asRecord(parsed);
    if (!obj || typeof obj.id !== "number") return;
    const pending = handle.pending.get(obj.id);
    if (!pending) return;
    handle.pending.delete(obj.id);
    clearTimeout(pending.timer);
    if (obj.error !== undefined) {
      const errObj = asRecord(obj.error);
      pending.reject(
        new Error(typeof errObj?.message === "string" ? errObj.message : "MCP stdio RPC error."),
      );
    } else {
      pending.resolve(obj.result);
    }
  }

  private sendStdioRequest(
    handle: StdioRuntimeHandle,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!handle.child.stdin || handle.child.stdin.destroyed) {
      return Promise.reject(new Error(`Connector stdin closed before "${method}".`));
    }
    const id = handle.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        handle.pending.delete(id);
        reject(new Error(`Connector "${method}" timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      timer.unref();
      handle.pending.set(id, { resolve, reject, timer });
      this.writeStdioJson(handle, { jsonrpc: "2.0", id, method, params });
    });
  }

  private writeStdioJson(handle: StdioRuntimeHandle, payload: Record<string, unknown>): void {
    if (!handle.child.stdin || handle.child.stdin.destroyed) return;
    handle.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private failStdioPending(handle: StdioRuntimeHandle, err: Error): void {
    for (const [id, pending] of handle.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      handle.pending.delete(id);
    }
  }

  private loadTokensFromDisk(): void {
    if (!this.tokenStorePath) return;
    try {
      const raw = readFileSync(this.tokenStorePath, "utf8");
      const parsed = asRecord(JSON.parse(raw));
      if (!parsed) return;
      for (const [id, value] of Object.entries(parsed)) {
        const obj = asRecord(value);
        if (typeof obj?.accessToken === "string" && obj.accessToken.length > 0) {
          this.tokens.set(id, {
            accessToken: obj.accessToken,
            ...(typeof obj.refreshToken === "string" ? { refreshToken: obj.refreshToken } : {}),
            ...(typeof obj.expiresAt === "string" ? { expiresAt: obj.expiresAt } : {}),
          });
        }
      }
    } catch {
      // Missing or unreadable token store starts empty.
    }
  }

  private saveTokensToDisk(): void {
    if (!this.tokenStorePath) return;
    try {
      mkdirSync(dirname(this.tokenStorePath), { recursive: true });
      const data: Record<string, StoredConnectorToken> = {};
      for (const [id, token] of this.tokens.entries()) {
        data[id] = token;
      }
      writeFileSync(this.tokenStorePath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(this.tokenStorePath, 0o600);
      } catch {
        // Ignore on platforms without POSIX chmod semantics.
      }
    } catch {
      // Best-effort local persistence.
    }
  }
}
