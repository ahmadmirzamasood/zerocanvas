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
const REQUEST_TIMEOUT_MS = 10_000;
/** Waits before each further try at renewing access, so a short outage goes unnoticed. */
const RETRY_DELAYS_MS = [500, 1_500];
export const UNREACHABLE_MESSAGE =
  "Couldn't reach ZeroCanvas. Check your internet connection and try again.";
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
  /** Ties an in-app approval to the authorization this runtime started. */
  consentCookie?: string;
};

/** The one OAuth client this computer uses at a server for connections made inside the app. */
type DeviceClient = { mcpUrl: string; clientId: string; clientName: AllowedMcpClient };

function parseDeviceClient(value: unknown): DeviceClient | null {
  if (!isRecord(value)) return null;
  const { mcpUrl, clientId, clientName } = value;
  if (typeof mcpUrl !== "string" || typeof clientId !== "string" || clientId.length === 0) {
    return null;
  }
  if (typeof clientName !== "string" || !ALLOWED_CLIENT_SET.has(clientName)) return null;
  return { mcpUrl, clientId, clientName: clientName as AllowedMcpClient };
}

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
  retryDelaysMs?: readonly number[];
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
  private readonly deviceClients = new Map<string, DeviceClient>();
  /** Projects whose access the user ended here or in Settings. */
  private readonly disconnected = new Set<string>();
  private readonly pendingFlows = new Map<string, PendingOAuthFlow>();
  private readonly inFlightRefresh = new Map<string, Promise<StoredMcpGrant | null>>();
  private readonly listeners = new Set<McpStatusListener>();
  private readonly grantsFilePath?: string;
  readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly retryDelaysMs: readonly number[];

  constructor(options: ZeroCanvasMcpManagerOptions = {}) {
    this.grantsFilePath = options.grantsFilePath;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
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
        ...(this.disconnected.has(projectId) ? { disconnected: true } : {}),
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
   * ZeroCanvas `/authorize` URL for `/mcp/consent`. With `inApp`, returns the signed consent
   * request instead, for the signed-in page to approve (`approveInApp`).
   */
  async startConnect(input: {
    projectId: string;
    mcpUrl: string;
    provider?: AgentProvider;
    clientName?: AllowedMcpClient;
    redirectUri: string;
    inApp?: boolean;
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
      // The renewal just showed that the user ended this access; only they bring it back.
      if (this.disconnected.has(input.projectId)) {
        throw new Error(
          "Your agents are disconnected from this project. Connect them to continue.",
        );
      }
    }

    if (input.inApp) {
      return this.startInApp({ ...input, mcpUrl, clientName });
    }
    const clientId = await this.registerClient(mcpUrl, clientName, input.redirectUri);
    const { state, authUrl } = this.beginFlow({ ...input, mcpUrl, clientId, clientName });
    return {
      status: "needs_consent",
      authUrl: authUrl.toString(),
      state,
      mcpStatus: this.getStatus(input.projectId),
    };
  }

  /**
   * Opens the authorization from here instead of a browser and hands its consent request to the
   * page. The server still decides: only the web app can sign the answer, for a signed-in user.
   */
  private async startInApp(input: {
    projectId: string;
    mcpUrl: string;
    clientName: AllowedMcpClient;
    redirectUri: string;
  }): Promise<DesktopMcpConnectResponse> {
    const known = this.deviceClients.get(input.mcpUrl) ?? this.clientOfEarlierGrant(input.mcpUrl);
    if (known) {
      const started = await this.openConsent(input, known);
      if (started) return started;
    }
    // First connection, or the server has forgotten the client.
    const { mcpUrl, clientName } = input;
    const clientId = await this.registerClient(mcpUrl, clientName, input.redirectUri);
    const started = await this.openConsent(input, { mcpUrl, clientId, clientName });
    if (!started) throw new Error("ZeroCanvas didn't accept the connection. Try again.");
    return started;
  }

  private clientOfEarlierGrant(mcpUrl: string): DeviceClient | undefined {
    return [...this.grants.values()].find((grant) => grant.mcpUrl === mcpUrl);
  }

  /** Null when the server doesn't know the client. */
  private async openConsent(
    input: { projectId: string; redirectUri: string },
    client: DeviceClient,
  ): Promise<DesktopMcpConnectResponse | null> {
    const { mcpUrl, clientId, clientName } = client;
    const { projectId, redirectUri } = input;
    const { state, authUrl } = this.beginFlow({
      projectId,
      redirectUri,
      mcpUrl,
      clientId,
      clientName,
    });
    const flow = this.pendingFlows.get(state);
    const res = await this.request(authUrl, { redirect: "manual" });
    const location = res.headers.get("location");
    const consentRequest =
      res.status === 302 && location ? new URL(location, mcpUrl).searchParams.get("request") : null;
    if (!flow || !consentRequest) {
      this.pendingFlows.delete(state);
      if (res.status >= 500) throw new Error("ZeroCanvas isn't answering. Try again in a minute.");
      return null;
    }
    flow.consentCookie = res.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    this.deviceClients.set(mcpUrl, { mcpUrl, clientId, clientName });
    this.persistToDisk();
    return {
      status: "needs_approval",
      state,
      consentRequest,
      mcpStatus: this.getStatus(projectId),
    };
  }

  /** Finishes an in-app start with the grant the web app signed. Throws a message for the user. */
  async approveInApp(input: { state: string; grant: string }): Promise<DesktopMcpStatus> {
    this.pruneExpiredFlows();
    const flow = this.pendingFlows.get(input.state);
    if (!flow?.consentCookie) throw new Error("This connection expired. Try again.");
    const { consentCookie } = flow;
    // One answer per start.
    flow.consentCookie = undefined;
    const url = new URL("/authorize/callback", `${flow.mcpUrl}/`);
    url.searchParams.set("grant", input.grant);
    const res = await this.request(url, {
      headers: { cookie: consentCookie },
      redirect: "manual",
    });
    const location = res.status === 302 ? res.headers.get("location") : null;
    const back = location ? new URL(location) : null;
    if (!back || `${back.origin}${back.pathname}` !== flow.redirectUri) {
      this.pendingFlows.delete(input.state);
      throw new Error(
        res.status === 403
          ? "Your plan's limit of connected agents is reached. Disconnect one in Settings → Connections, then try again."
          : "ZeroCanvas didn't accept the connection. Try again.",
      );
    }
    const result = await this.handleCallback({
      code: back.searchParams.get("code"),
      state: back.searchParams.get("state"),
      error: back.searchParams.get("error"),
    });
    if (!result.ok) throw new Error(result.message);
    return result.mcpStatus;
  }

  /** A request to ZeroCanvas; throws a message for the user when there is no answer. */
  private async request(input: string | URL, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(input, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new Error(UNREACHABLE_MESSAGE);
    }
  }

  /**
   * One renewal, tried again while there is no usable answer. Repeating it is safe: the server
   * accepts the previous refresh token until the new one is used.
   */
  private async requestRenewal(url: string, body: string): Promise<Response | null> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }).catch(() => null);
      if (res && res.status < 500 && res.status !== 429) return res;
      const delay = this.retryDelaysMs[attempt];
      if (delay === undefined) return null;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  private async registerClient(
    mcpUrl: string,
    clientName: AllowedMcpClient,
    redirectUri: string,
  ): Promise<string> {
    const regRes = await this.request(`${mcpUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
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
    return regParsed.client_id;
  }

  private beginFlow(input: {
    projectId: string;
    mcpUrl: string;
    clientId: string;
    clientName: AllowedMcpClient;
    redirectUri: string;
  }): { state: string; authUrl: URL } {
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
      mcpUrl: input.mcpUrl,
      clientId: input.clientId,
      clientName: input.clientName,
      codeVerifier,
      redirectUri: input.redirectUri,
      expiresAtMs: this.now() + PENDING_FLOW_TTL_MS,
    });

    const authUrl = new URL("/authorize", `${input.mcpUrl}/`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", input.clientId);
    authUrl.searchParams.set("redirect_uri", input.redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "read write");
    authUrl.searchParams.set("state", state);

    return { state, authUrl };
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

    const tokenRes = await this.request(`${flow.mcpUrl}/oauth/token`, {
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
    this.disconnected.delete(flow.projectId);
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
    this.disconnected.add(projectId);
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
      const res = await this.requestRenewal(`${grant.mcpUrl}/oauth/token`, body.toString());
      // An outage says nothing about the access itself; keep it and try again next time.
      if (!res) return null;
      if (!res.ok) {
        // Revoked in Settings, or unused for 30 days. The answer is the same for both, so treat it
        // as the user's decision: they connect again themselves.
        this.grants.delete(grant.projectId);
        this.disconnected.add(grant.projectId);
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
      for (const item of Array.isArray(parsed.clients) ? parsed.clients : []) {
        const client = parseDeviceClient(item);
        if (client) this.deviceClients.set(client.mcpUrl, client);
      }
      for (const id of Array.isArray(parsed.disconnected) ? parsed.disconnected : []) {
        if (typeof id === "string") this.disconnected.add(id);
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
          clients: [...this.deviceClients.values()],
          disconnected: [...this.disconnected],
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
