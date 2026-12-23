/**
 * Project-scoped ZeroCanvas MCP OAuth 2.1 grant handoff and local token manager
 * (P11-5, `docs/engineering/DESKTOP_AGENTS.md §5.1`).
 *
 * Performs RFC 7591 dynamic client registration, PKCE S256 authorization code handoff via the
 * desktop server's loopback callback, and rotating refresh-token renewal. Tokens stay strictly
 * local in memory and an optional `0o600` local file — never returned to the renderer or logged.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AgentProvider,
  ALLOWED_MCP_CLIENTS,
  type AllowedMcpClient,
  type DesktopMcpConnectResponse,
  type DesktopMcpStatus,
  desktopMcpStatusSchema,
  MCP_CLIENT_FOR_PROVIDER,
  type McpScope,
  PROVIDER_DISPLAY_NAMES,
} from "@zerocanvas/protocol";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const PENDING_FLOW_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 60_000;
const MAX_PENDING_FLOWS = 64;
const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const ALLOWED_CLIENT_SET = new Set<string>(ALLOWED_MCP_CLIENTS);

export type StoredMcpGrant = {
  projectId: string;
  mcpUrl: string;
  clientId: string;
  clientName: AllowedMcpClient;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string;
  scopes: McpScope[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseStoredGrant(value: unknown): StoredMcpGrant | null {
  if (!isRecord(value)) return null;
  const { projectId, mcpUrl, clientId, clientName, accessToken, refreshToken, expiresAt, scopes } =
    value;
  if (
    typeof projectId !== "string" ||
    projectId.length === 0 ||
    projectId.length > 64 ||
    typeof mcpUrl !== "string" ||
    typeof clientId !== "string" ||
    clientId.length === 0 ||
    typeof clientName !== "string" ||
    !ALLOWED_CLIENT_SET.has(clientName) ||
    typeof accessToken !== "string" ||
    accessToken.length === 0 ||
    typeof expiresAt !== "string" ||
    Number.isNaN(Date.parse(expiresAt)) ||
    !Array.isArray(scopes)
  ) {
    return null;
  }
  const validScopes = scopes.filter((s): s is McpScope => s === "read" || s === "write");
  return {
    projectId,
    mcpUrl,
    clientId,
    clientName: clientName as AllowedMcpClient,
    accessToken,
    ...(typeof refreshToken === "string" && refreshToken.length > 0 ? { refreshToken } : {}),
    expiresAt,
    scopes: validScopes,
  };
}

function parseRegisterResponse(value: unknown): { client_id: string } | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.client_id !== "string" ||
    value.client_id.length === 0 ||
    value.client_id.length > 256
  ) {
    return null;
  }
  return { client_id: value.client_id };
}

function parseTokenResponse(value: unknown): {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
} | null {
  if (!isRecord(value)) return null;
  if (typeof value.access_token !== "string" || value.access_token.length === 0) return null;
  return {
    access_token: value.access_token,
    ...(typeof value.refresh_token === "string" && value.refresh_token.length > 0
      ? { refresh_token: value.refresh_token }
      : {}),
    ...(typeof value.expires_in === "number" && value.expires_in > 0
      ? { expires_in: value.expires_in }
      : {}),
    ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
  };
}

type PendingOAuthFlow = {
  state: string;
  projectId: string;
  mcpUrl: string;
  clientId: string;
  clientName: AllowedMcpClient;
  codeVerifier: string;
  redirectUri: string;
  expiresAtMs: number;
};

export type ActiveMcpToken = {
  accessToken: string;
  mcpUrl: string;
  clientName: AllowedMcpClient;
  scopes: McpScope[];
  expiresAt: string;
};

export type OAuthCallbackResult =
  | {
      ok: true;
      status: 200;
      title: string;
      message: string;
      mcpStatus: DesktopMcpStatus;
    }
  | {
      ok: false;
      status: 200 | 400 | 502;
      title: string;
      message: string;
    };

export type McpStatusListener = (status: DesktopMcpStatus) => void;

export type ZeroCanvasMcpManagerOptions = {
  grantsFilePath?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
};

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function sha256Base64Url(input: string): string {
  return toBase64Url(createHash("sha256").update(input, "utf8").digest());
}

function normalizeBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MCP URL must use http:// or https://");
  }
  return url.toString().replace(/\/+$/, "");
}

function parseScopes(raw: string | undefined): McpScope[] {
  if (!raw) return ["read", "write"];
  const found = raw.split(/\s+/).filter((s): s is McpScope => s === "read" || s === "write");
  return found.length > 0 ? [...new Set(found)] : ["read"];
}

/** Maps a local agent provider to its allowed ZeroCanvas MCP OAuth client name. */
export function clientNameForProvider(
  provider?: AgentProvider,
  explicit?: AllowedMcpClient,
): AllowedMcpClient {
  if (explicit) return explicit;
  if (!provider) return "Claude Code";
  const name = MCP_CLIENT_FOR_PROVIDER[provider];
  if (!name) {
    throw new Error(
      `${PROVIDER_DISPLAY_NAMES[provider]} can't connect to ZeroCanvas projects yet.`,
    );
  }
  return name;
}

export class ZeroCanvasMcpManager {
  private readonly grants = new Map<string, StoredMcpGrant>();
  private readonly pendingFlows = new Map<string, PendingOAuthFlow>();
  private readonly inFlightRefresh = new Map<string, Promise<StoredMcpGrant | null>>();
  private readonly listeners = new Set<McpStatusListener>();
  private readonly grantsFilePath?: string;
  readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(options: ZeroCanvasMcpManagerOptions = {}) {
    this.grantsFilePath = options.grantsFilePath;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  subscribe(listener: McpStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStatus(projectId: string): DesktopMcpStatus {
    const grant = this.grants.get(projectId);
    if (!grant) {
      return desktopMcpStatusSchema.parse({
        connected: false,
        projectId,
        scopes: [],
      });
    }
    const stillValid = Date.parse(grant.expiresAt) > this.now() || Boolean(grant.refreshToken);
    return desktopMcpStatusSchema.parse({
      connected: stillValid,
      projectId: grant.projectId,
      mcpUrl: grant.mcpUrl,
      clientName: grant.clientName,
      scopes: grant.scopes,
      expiresAt: grant.expiresAt,
    });
  }

  /**
   * Ensures a project-scoped OAuth 2.1 grant exists. Returns `connected` when an active or
   * refreshable grant is already cached; otherwise registers a PKCE OAuth flow and returns the
   * ZeroCanvas `/authorize` URL for `/mcp/consent`.
   */
  async startConnect(input: {
    projectId: string;
    mcpUrl: string;
    provider?: AgentProvider;
    clientName?: AllowedMcpClient;
    redirectUri: string;
  }): Promise<DesktopMcpConnectResponse> {
    const mcpUrl = normalizeBaseUrl(input.mcpUrl);
    const clientName = clientNameForProvider(input.provider, input.clientName);

    const existing = this.grants.get(input.projectId);
    if (existing && existing.mcpUrl === mcpUrl) {
      const valid = await this.getValidAccessToken(input.projectId);
      if (valid) {
        return {
          status: "connected",
          mcpStatus: this.getStatus(input.projectId),
        };
      }
    }

    const regRes = await this.fetchImpl(`${mcpUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [input.redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    if (!regRes.ok) {
      throw new Error(`MCP OAuth client registration failed (${regRes.status}).`);
    }
    const regParsed = parseRegisterResponse(await regRes.json().catch(() => null));
    if (!regParsed) {
      throw new Error("MCP OAuth client registration returned an invalid response.");
    }

    const codeVerifier = toBase64Url(randomBytes(32));
    const codeChallenge = sha256Base64Url(codeVerifier);
    const state = toBase64Url(randomBytes(32));

    this.pruneExpiredFlows();
    if (this.pendingFlows.size >= MAX_PENDING_FLOWS) {
      const oldestKey = this.pendingFlows.keys().next().value;
      if (oldestKey) this.pendingFlows.delete(oldestKey);
    }

    this.pendingFlows.set(state, {
      state,
      projectId: input.projectId,
      mcpUrl,
      clientId: regParsed.client_id,
      clientName,
      codeVerifier,
      redirectUri: input.redirectUri,
      expiresAtMs: this.now() + PENDING_FLOW_TTL_MS,
    });

    const authUrl = new URL("/authorize", `${mcpUrl}/`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", regParsed.client_id);
    authUrl.searchParams.set("redirect_uri", input.redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "read write");
    authUrl.searchParams.set("state", state);

    return {
      status: "needs_consent",
      authUrl: authUrl.toString(),
      state,
      mcpStatus: this.getStatus(input.projectId),
    };
  }

  /** Completes a pending OAuth 2.1 PKCE callback on `GET /mcp/oauth/callback`. */
  async handleCallback(params: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    errorDescription?: string | null;
  }): Promise<OAuthCallbackResult> {
    this.pruneExpiredFlows();
    const state = params.state?.trim() ?? "";
    if (!state) {
      return {
        ok: false,
        status: 400,
        title: "Invalid authorization callback",
        message: "Missing OAuth state. Start connecting again from ZeroCanvas.",
      };
    }

    const flow = this.pendingFlows.get(state);
    this.pendingFlows.delete(state);
    if (!flow || flow.expiresAtMs <= this.now()) {
      return {
        ok: false,
        status: 400,
        title: "Authorization expired",
        message: "This connection link expired. Start connecting again from ZeroCanvas.",
      };
    }

    if (params.error) {
      return {
        ok: false,
        status: 200,
        title: "Connection cancelled",
        message: params.errorDescription?.trim() || "ZeroCanvas MCP access was not granted.",
      };
    }

    const code = params.code?.trim() ?? "";
    if (!code) {
      return {
        ok: false,
        status: 400,
        title: "Missing authorization code",
        message: "Start connecting again from ZeroCanvas.",
      };
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: flow.clientId,
      code,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.codeVerifier,
    });

    const tokenRes = await this.fetchImpl(`${flow.mcpUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!tokenRes.ok) {
      return {
        ok: false,
        status: 502,
        title: "Connection failed",
        message: "Could not complete token exchange with ZeroCanvas MCP. Try again.",
      };
    }

    const parsed = parseTokenResponse(await tokenRes.json().catch(() => null));
    if (!parsed) {
      return {
        ok: false,
        status: 502,
        title: "Connection failed",
        message: "ZeroCanvas MCP returned an invalid token payload.",
      };
    }

    const ttlSeconds = parsed.expires_in ?? DEFAULT_TOKEN_TTL_SECONDS;
    const grant: StoredMcpGrant = {
      projectId: flow.projectId,
      mcpUrl: flow.mcpUrl,
      clientId: flow.clientId,
      clientName: flow.clientName,
      accessToken: parsed.access_token,
      ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
      expiresAt: new Date(this.now() + ttlSeconds * 1000).toISOString(),
      scopes: parseScopes(parsed.scope),
    };

    this.grants.set(flow.projectId, grant);
    this.persistToDisk();

    const mcpStatus = this.getStatus(flow.projectId);
    this.notify(mcpStatus);

    return {
      ok: true,
      status: 200,
      title: "Connected to ZeroCanvas",
      message: "You can close this tab and return to the ZeroCanvas editor.",
      mcpStatus,
    };
  }

  /**
   * Returns a valid access token for `projectId`, automatically renewing via `refresh_token` if
   * the cached access token is expired or within 60 s of expiry.
   */
  async getValidAccessToken(projectId: string): Promise<ActiveMcpToken | null> {
    const grant = this.grants.get(projectId);
    if (!grant) return null;

    if (Date.parse(grant.expiresAt) > this.now() + REFRESH_SKEW_MS) {
      return {
        accessToken: grant.accessToken,
        mcpUrl: grant.mcpUrl,
        clientName: grant.clientName,
        scopes: grant.scopes,
        expiresAt: grant.expiresAt,
      };
    }

    if (!grant.refreshToken) {
      return null;
    }

    const existingRefresh = this.inFlightRefresh.get(projectId);
    if (existingRefresh) {
      const refreshed = await existingRefresh;
      return refreshed
        ? {
            accessToken: refreshed.accessToken,
            mcpUrl: refreshed.mcpUrl,
            clientName: refreshed.clientName,
            scopes: refreshed.scopes,
            expiresAt: refreshed.expiresAt,
          }
        : null;
    }

    const promise = this.refreshGrant(grant).finally(() => {
      this.inFlightRefresh.delete(projectId);
    });
    this.inFlightRefresh.set(projectId, promise);
    const refreshed = await promise;
    return refreshed
      ? {
          accessToken: refreshed.accessToken,
          mcpUrl: refreshed.mcpUrl,
          clientName: refreshed.clientName,
          scopes: refreshed.scopes,
          expiresAt: refreshed.expiresAt,
        }
      : null;
  }

  disconnect(projectId: string): DesktopMcpStatus {
    this.grants.delete(projectId);
    this.persistToDisk();
    const status = this.getStatus(projectId);
    this.notify(status);
    return status;
  }

  private async refreshGrant(grant: StoredMcpGrant): Promise<StoredMcpGrant | null> {
    if (!grant.refreshToken) return null;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: grant.clientId,
      refresh_token: grant.refreshToken,
    });

    try {
      const res = await this.fetchImpl(`${grant.mcpUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!res.ok) {
        this.grants.delete(grant.projectId);
        this.persistToDisk();
        this.notify(this.getStatus(grant.projectId));
        return null;
      }

      const parsed = parseTokenResponse(await res.json().catch(() => null));
      if (!parsed) return null;

      const ttlSeconds = parsed.expires_in ?? DEFAULT_TOKEN_TTL_SECONDS;
      const updated: StoredMcpGrant = {
        ...grant,
        accessToken: parsed.access_token,
        refreshToken: parsed.refresh_token ?? grant.refreshToken,
        expiresAt: new Date(this.now() + ttlSeconds * 1000).toISOString(),
        scopes: parsed.scope ? parseScopes(parsed.scope) : grant.scopes,
      };
      this.grants.set(grant.projectId, updated);
      this.persistToDisk();
      this.notify(this.getStatus(grant.projectId));
      return updated;
    } catch {
      return null;
    }
  }

  private pruneExpiredFlows(): void {
    const now = this.now();
    for (const [state, flow] of this.pendingFlows.entries()) {
      if (flow.expiresAtMs <= now) {
        this.pendingFlows.delete(state);
      }
    }
  }

  private notify(status: DesktopMcpStatus): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(status);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.grantsFilePath) return;
    try {
      const raw = readFileSync(this.grantsFilePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.grants)) return;
      for (const item of parsed.grants) {
        const grant = parseStoredGrant(item);
        if (grant) this.grants.set(grant.projectId, grant);
      }
    } catch {
      // Missing or unreadable grants file starts with an empty grant store.
    }
  }

  private persistToDisk(): void {
    if (!this.grantsFilePath) return;
    try {
      mkdirSync(dirname(this.grantsFilePath), { recursive: true });
      const payload = JSON.stringify(
        {
          version: 1,
          grants: [...this.grants.values()],
        },
        null,
        2,
      );
      const tmpPath = `${this.grantsFilePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, this.grantsFilePath);
    } catch {
      // Best-effort local persistence.
    }
  }
}
