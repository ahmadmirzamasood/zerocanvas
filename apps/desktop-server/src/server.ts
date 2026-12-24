/**
 * Embedded loopback HTTP + WebSocket server for ZeroCanvas Desktop (P11-3).
 *
 * Strictly binds to `127.0.0.1` on an ephemeral port (by default `0`). Every HTTP endpoint and
 * WebSocket upgrade requires the per-launch bearer token and rejects foreign `Origin` headers.
 */
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  agentProviderSchema,
  DESKTOP_BRIDGE_VERSION,
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_MAX_WS_MESSAGE_BYTES,
  DESKTOP_WS_PROTOCOL,
  type DesktopHealthResponse,
  type DesktopProvidersSnapshot,
  type DesktopUsageResponse,
  type DesktopWsServerMessage,
  desktopMcpApproveRequestSchema,
  desktopMcpConnectorUpsertRequestSchema,
  desktopMcpConnectRequestSchema,
  desktopMcpDisconnectRequestSchema,
  desktopUsageRefreshRequestSchema,
  desktopWsClientMessageSchema,
  MCP_CLIENT_FOR_PROVIDER,
  type McpInjectionTransport,
  PROVIDER_DISPLAY_NAMES,
  providerInstanceIdSchema,
} from "@zerocanvas/protocol";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import {
  type AuthConfig,
  type AuthResult,
  constantTimeEqual,
  extractBearerToken,
  generateLaunchToken,
  parseAllowedOrigins,
  verifyCorsPreflight,
  verifyHttpRequest,
  verifyWsUpgrade,
} from "./auth.ts";
import { McpConnectorManager } from "./mcp/connectors.ts";
import { buildZeroCanvasMcpInjection } from "./mcp/injection.ts";
import { UNREACHABLE_MESSAGE, ZeroCanvasMcpManager } from "./mcp/oauth.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import type { McpServerInjection, ProviderAdapter, SendTurnInput } from "./providers/types.ts";
import { UsageLimitRecoveryReactor } from "./usage/recovery-reactor.ts";
import { ProviderUsageRegistry } from "./usage/registry.ts";
import { TokenAnalyticsTracker } from "./usage/transcript-analytics.ts";

export type DesktopServerOptions = {
  token: string;
  allowedOrigins: string | readonly string[];
  /** Ephemeral port by default (`0`). */
  port?: number;
  /** When true, requests without an `Origin` header are also rejected with 403. */
  requireOrigin?: boolean;
  /** Optional provider registry (created with defaults when omitted). */
  registry?: ProviderRegistry;
  /** Optional ZeroCanvas MCP OAuth manager (created with defaults when omitted). */
  mcpManager?: ZeroCanvasMcpManager;
  /** Optional desktop-only outbound MCP connector manager (created with defaults when omitted). */
  connectorManager?: McpConnectorManager;
  /** Optional live provider usage fetcher registry (created with defaults when omitted). */
  usageRegistry?: ProviderUsageRegistry;
  /** Optional local transcript & turn token analytics tracker. */
  tokenAnalytics?: TokenAnalyticsTracker;
  /** Optional rate-limit auto-recovery reactor (created with defaults when omitted). */
  recoveryReactor?: UsageLimitRecoveryReactor;
  /** Extra milliseconds to wait past `resetAt` before auto-resuming (default `0`). */
  recoveryResumeBufferMs?: number;
  /**
   * How injected `zerocanvas` MCP entries reach `workers/mcp`:
   * - `"direct"` (default): points directly at `<mcpUrl>/mcp` with the short-lived OAuth bearer token.
   * - `"proxy"`: routes through `http://127.0.0.1:<port>/mcp/proxy/<projectId>` with auto-refresh.
   */
  mcpInjectionMode?: "direct" | "proxy";
  /** Where sessions started with `cwd: "."` run, one private folder per project. */
  workspacesDir?: string;
  /** Run startup binary/auth auto-detection when the server starts. */
  autoDetectOnStart?: boolean;
};

/** A turn that can't start because there is no project token. */
class ProjectAccessError extends Error {}

export type DesktopServerHandle = {
  host: typeof DESKTOP_LOOPBACK_HOST;
  port: number;
  httpUrl: string;
  wsUrl: string;
  registry: ProviderRegistry;
  mcpManager: ZeroCanvasMcpManager;
  connectorManager: McpConnectorManager;
  usageRegistry: ProviderUsageRegistry;
  tokenAnalytics: TokenAnalyticsTracker;
  recoveryReactor: UsageLimitRecoveryReactor;
  close: () => Promise<void>;
};

function sendJson(res: ServerResponse, status: number, body: unknown, origin: string | null): void {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    vary: "Origin",
  };
  if (origin) {
    headers["access-control-allow-origin"] = origin;
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function rejectUpgrade(
  socket: Socket,
  status: 401 | 403 | 404,
  code: string,
  message: string,
): void {
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Not Found";
  const body = JSON.stringify({ error: { code, message } });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Content-Type: application/json; charset=utf-8\r\n" +
      "Connection: close\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "\r\n" +
      body,
  );
  socket.destroy();
}

function sendWs(ws: WebSocket, msg: DesktopWsServerMessage): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function rawDataToText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function sendHtml(res: ServerResponse, status: number, title: string, message: string): void {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const body = `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto"><h1>${esc(title)}</h1><p>${esc(message)}</p></body>`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", `http://${DESKTOP_LOOPBACK_HOST}`);
  } catch {
    return new URL("/", `http://${DESKTOP_LOOPBACK_HOST}`);
  }
}

function pathnameOf(req: IncomingMessage): string {
  return parseUrl(req).pathname;
}

export async function createDesktopServer(
  options: DesktopServerOptions,
): Promise<DesktopServerHandle> {
  if (options.token.length < 32) {
    throw new Error("Desktop server token must be at least 32 characters.");
  }
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins);
  if (allowedOrigins.size === 0) {
    throw new Error("At least one allowed origin is required.");
  }

  const authConfig: AuthConfig = {
    token: options.token,
    allowedOrigins,
    requireOrigin: options.requireOrigin,
  };
  const startedAt = new Date().toISOString();
  const registry = options.registry ?? new ProviderRegistry();
  const mcpManager = options.mcpManager ?? new ZeroCanvasMcpManager();
  const connectorManager = options.connectorManager ?? new McpConnectorManager();
  const usageRegistry = options.usageRegistry ?? new ProviderUsageRegistry();
  const workspacesDir =
    options.workspacesDir ?? join(homedir(), ".zerocanvas", "desktop", "workspaces");
  const tokenAnalytics = options.tokenAnalytics ?? new TokenAnalyticsTracker({ workspacesDir });
  const recoveryReactor =
    options.recoveryReactor ??
    new UsageLimitRecoveryReactor({
      getCredentialFingerprint: (provider, instanceId) =>
        usageRegistry.getCredentialFingerprint(provider, instanceId),
      isSessionResumable: (sessionId) => {
        const adapter = registry.findAdapterForSession(sessionId);
        const summary = adapter?.inspectSession(sessionId);
        return Boolean(summary && summary.status === "idle");
      },
      dispatchResume: async ({ sessionId, prompt, selection }) => {
        const adapter = registry.findAdapterForSession(sessionId);
        if (!adapter) {
          throw new Error(`Session "${sessionId}" was not found.`);
        }
        return sendTurn(adapter, { sessionId, prompt, selection });
      },
      resumeBufferMs: options.recoveryResumeBufferMs,
    });
  const mcpInjectionMode = options.mcpInjectionMode ?? "direct";
  let boundHttpUrl = "";

  /** The runtime's own cwd is wherever the app was launched, so agents get a private folder. */
  const resolveSessionCwd = (cwd: string, projectId?: string): string => {
    if (cwd !== ".") return cwd;
    const dir = join(workspacesDir, projectId ?? "default");
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  /** Keys for agents that use the MCP proxy. Each opens one project's proxy route, nothing else. */
  const proxyTokens = new Map<string, string>();
  const proxyTokenFor = (projectId: string): string => {
    const token = proxyTokens.get(projectId) ?? generateLaunchToken();
    proxyTokens.set(projectId, token);
    return token;
  };
  const isProxyRequest = (req: IncomingMessage, pathname: string): boolean => {
    if (req.headers.origin !== undefined || !pathname.startsWith("/mcp/proxy/")) return false;
    const expected = proxyTokens.get(pathname.slice("/mcp/proxy/".length));
    const presented = extractBearerToken(req.headers.authorization);
    return Boolean(expected && presented && constantTimeEqual(expected, presented));
  };

  const resolveInjection = async (
    projectId: string,
    transport: McpInjectionTransport,
    adapter: ProviderAdapter,
  ): Promise<McpServerInjection | null> => {
    const active = await mcpManager.getValidAccessToken(projectId);
    if (!active) return null;
    // ACP agents keep the credentials they start with, and the project token expires within hours.
    const useProxy = mcpInjectionMode === "proxy" || !adapter.updateMcpInjection;
    return buildZeroCanvasMcpInjection({
      transport,
      projectId,
      targetUrl: useProxy
        ? `${boundHttpUrl}/mcp/proxy/${encodeURIComponent(projectId)}`
        : `${active.mcpUrl}/mcp`,
      bearerToken: useProxy ? proxyTokenFor(projectId) : active.accessToken,
    });
  };

  /** Why there is no project token: the access can be fine while ZeroCanvas can't be reached. */
  const accessProblem = (projectId: string): string =>
    mcpManager.getStatus(projectId).connected
      ? UNREACHABLE_MESSAGE
      : "Your agents aren't connected to this project. Connect them to continue.";

  /** Sends a turn with a current project token; the one from session start expires within hours. */
  const sendTurn = async (
    adapter: ProviderAdapter,
    input: SendTurnInput,
  ): Promise<{ turnId: string }> => {
    const session = adapter.inspectSession(input.sessionId);
    if (session?.projectId && session.mcpTransport) {
      const injection = await resolveInjection(session.projectId, session.mcpTransport, adapter);
      if (!injection) {
        throw new ProjectAccessError(accessProblem(session.projectId));
      }
      adapter.updateMcpInjection?.(input.sessionId, injection);
    }
    return adapter.sendTurn(input);
  };

  const buildUsageResponse = async (opts?: {
    provider?: ReturnType<typeof agentProviderSchema.parse>;
    instanceId?: string;
    force?: boolean;
  }): Promise<DesktopUsageResponse> => {
    const snapshots = await usageRegistry.fetchAll({
      provider: opts?.provider,
      instanceId: opts?.instanceId,
      force: opts?.force,
    });
    const analytics = await (opts?.force ? tokenAnalytics.refresh() : tokenAnalytics.getSummary());
    return {
      snapshots,
      analytics,
      fetchedAt: new Date().toISOString(),
    };
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: DESKTOP_MAX_WS_MESSAGE_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(DESKTOP_WS_PROTOCOL) ? DESKTOP_WS_PROTOCOL : false,
  });

  const broadcastWs = (msg: DesktopWsServerMessage) => {
    for (const client of wss.clients) {
      sendWs(client, msg);
    }
  };

  const unsubscribeRegistry = registry.subscribe((event) => {
    broadcastWs({ type: "provider.event", event });
    void recoveryReactor.handleProviderEvent(event);
    if (event.type === "turn.completed" && event.usage) {
      const adapter = registry.findAdapterForSession(event.sessionId);
      const session = adapter?.inspectSession(event.sessionId);
      if (session) {
        tokenAnalytics.recordTurnUsage({
          provider: session.provider,
          model: session.model,
          usage: event.usage,
          timestamp: event.timestamp,
        });
        void buildUsageResponse()
          .then((usage) => {
            if (!closed) {
              broadcastWs({
                type: "usage.snapshot",
                snapshots: usage.snapshots,
                analytics: usage.analytics,
                fetchedAt: usage.fetchedAt,
              });
            }
          })
          .catch(() => {});
      }
    }
  });
  const unsubscribeMcp = mcpManager.subscribe((status) => {
    broadcastWs({ type: "mcp.status", status });
  });
  const unsubscribeAccounts = usageRegistry.onAccountsChanged(() => {
    recoveryReactor.bumpPolicyEpoch();
  });
  const unsubscribeRecovery = recoveryReactor.subscribe((update) => {
    if (!closed) {
      broadcastWs({
        type: "recovery.state",
        sessionId: update.sessionId,
        recovery: update.recovery,
        fields: update.fields,
        ...(update.reason ? { reason: update.reason } : {}),
      });
    }
  });

  wss.on("connection", (ws) => {
    sendWs(ws, {
      type: "hello",
      version: DESKTOP_BRIDGE_VERSION,
      serverTime: new Date().toISOString(),
    });

    ws.on("message", (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawDataToText(raw));
      } catch {
        sendWs(ws, {
          type: "error",
          code: "INVALID_JSON",
          message: "WebSocket message must be valid JSON.",
        });
        return;
      }

      const parsed = desktopWsClientMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        sendWs(ws, {
          type: "error",
          code: "INVALID_MESSAGE",
          message: "WebSocket message did not match the desktop protocol schema.",
        });
        return;
      }

      const msg = parsed.data;
      if (msg.type === "ping") {
        sendWs(ws, {
          type: "pong",
          id: msg.id,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      void (async () => {
        try {
          if (msg.type === "providers.refresh") {
            const snapshot = await registry.refreshAll({ forceDiscovery: true });
            sendWs(ws, { type: "providers.snapshot", id: msg.id, snapshot });
            return;
          }

          if (msg.type === "usage.refresh") {
            const usage = await buildUsageResponse({
              provider: msg.provider,
              instanceId: msg.instanceId,
              force: msg.force,
            });
            sendWs(ws, {
              type: "usage.snapshot",
              id: msg.id,
              snapshots: usage.snapshots,
              analytics: usage.analytics,
              fetchedAt: usage.fetchedAt,
            });
            return;
          }

          if (msg.type === "session.start") {
            const adapter = registry.getAdapter(msg.selection.provider);
            if (!adapter || !MCP_CLIENT_FOR_PROVIDER[msg.selection.provider]) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "PROVIDER_UNSUPPORTED",
                message: `${PROVIDER_DISPLAY_NAMES[msg.selection.provider]} can't be used in ZeroCanvas yet.`,
              });
              return;
            }

            let mcpInjection: McpServerInjection | undefined;
            if (msg.projectId) {
              const injection = await resolveInjection(
                msg.projectId,
                msg.mcpTransport ?? "http",
                adapter,
              );
              if (!injection) {
                sendWs(ws, {
                  type: "error",
                  id: msg.id,
                  code: "MCP_NOT_CONNECTED",
                  message: accessProblem(msg.projectId),
                });
                return;
              }
              mcpInjection = injection;
            }

            const cwd = resolveSessionCwd(msg.cwd, msg.projectId);
            const summary = await adapter.startSession({
              cwd,
              selection: msg.selection,
              binaryPath: msg.binaryPath,
              projectId: msg.projectId,
              mcpInjection,
              extraMcpServers: connectorManager.getActiveConnectorSnapshot(),
            });
            recoveryReactor.registerSession({
              sessionId: summary.sessionId,
              provider: summary.provider,
              providerInstanceId: msg.providerInstanceId,
              model: summary.model,
              selection: msg.selection,
              cwd,
              projectId: msg.projectId,
              binaryPath: msg.binaryPath,
              mcpTransport: msg.mcpTransport,
            });
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: summary.sessionId });
            return;
          }

          if (msg.type === "session.send_turn") {
            const adapter = registry.findAdapterForSession(msg.sessionId);
            if (!adapter) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "SESSION_NOT_FOUND",
                message: `Session "${msg.sessionId}" was not found.`,
              });
              return;
            }
            const prepared = await recoveryReactor.prepareTurnAdmission(
              msg.sessionId,
              msg.selection,
            );
            const { turnId } = await sendTurn(adapter, {
              sessionId: msg.sessionId,
              prompt: msg.prompt,
              selection: msg.selection,
            });
            if (prepared) {
              recoveryReactor.commitTurnAdmission(msg.sessionId, turnId, msg.prompt, prepared);
            }
            sendWs(ws, {
              type: "session.ack",
              id: msg.id,
              sessionId: msg.sessionId,
              turnId,
            });
            return;
          }

          if (msg.type === "session.interrupt") {
            const adapter = registry.findAdapterForSession(msg.sessionId);
            if (!adapter) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "SESSION_NOT_FOUND",
                message: `Session "${msg.sessionId}" was not found.`,
              });
              return;
            }
            recoveryReactor.recordUserStop(msg.sessionId, msg.turnId);
            await adapter.interruptTurn(msg.sessionId, msg.turnId);
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: msg.sessionId });
            return;
          }

          if (msg.type === "session.respond_approval") {
            const adapter = registry.findAdapterForSession(msg.sessionId);
            if (!adapter?.respondToApproval) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "SESSION_NOT_FOUND",
                message: `Session "${msg.sessionId}" was not found.`,
              });
              return;
            }
            await adapter.respondToApproval(msg);
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: msg.sessionId });
            return;
          }

          if (msg.type === "session.stop") {
            const adapter = registry.findAdapterForSession(msg.sessionId);
            if (!adapter) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "SESSION_NOT_FOUND",
                message: `Session "${msg.sessionId}" was not found.`,
              });
              return;
            }
            recoveryReactor.recordUserStop(msg.sessionId);
            await adapter.stopSession(msg.sessionId);
            recoveryReactor.removeSession(msg.sessionId);
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: msg.sessionId });
            return;
          }

          if (msg.type === "recovery.cancel") {
            const state = recoveryReactor.getState(msg.sessionId);
            if (!state) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "SESSION_NOT_FOUND",
                message: `Session "${msg.sessionId}" was not found.`,
              });
              return;
            }
            recoveryReactor.cancelRecovery(msg.sessionId, msg.recoveryId);
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: msg.sessionId });
          }
        } catch (err) {
          sendWs(ws, {
            type: "error",
            id: msg.id,
            code: err instanceof ProjectAccessError ? "MCP_NOT_CONNECTED" : "RUNTIME_ERROR",
            message: err instanceof Error ? err.message.slice(0, 500) : "Runtime request failed.",
          });
        }
      })();
    });
  });

  const server = createServer((req, res) => {
    const reqUrl = parseUrl(req);
    const pathname = reqUrl.pathname;

    // Browser OAuth 2.1 callback does not carry desktop bearer headers; validated by single-use state.
    if (req.method === "GET" && pathname === "/mcp/oauth/callback") {
      void mcpManager
        .handleCallback({
          code: reqUrl.searchParams.get("code"),
          state: reqUrl.searchParams.get("state"),
          error: reqUrl.searchParams.get("error"),
          errorDescription: reqUrl.searchParams.get("error_description"),
        })
        .then((result) => {
          sendHtml(res, result.status, result.title, result.message);
        })
        .catch(() => {
          sendHtml(
            res,
            502,
            "Connection failed",
            "Could not complete ZeroCanvas MCP authorization.",
          );
        });
      return;
    }

    if (req.method === "GET" && pathname === "/mcp/connectors/oauth/callback") {
      const state = reqUrl.searchParams.get("state") ?? "";
      const code = reqUrl.searchParams.get("code") ?? "";
      if (!state || !code) {
        sendHtml(res, 400, "Authorization failed", "Missing OAuth state or authorization code.");
        return;
      }
      void connectorManager
        .handleOAuthCallback(state, code)
        .then((status) => {
          sendHtml(
            res,
            200,
            "Connector authorized",
            `Connected "${status.name}". You can close this window and return to ZeroCanvas Desktop.`,
          );
        })
        .catch((err: unknown) => {
          sendHtml(
            res,
            400,
            "Authorization failed",
            err instanceof Error ? err.message : "Could not complete connector OAuth flow.",
          );
        });
      return;
    }

    if (req.method === "OPTIONS") {
      const preflight = verifyCorsPreflight(req, allowedOrigins);
      if (!preflight.ok) {
        sendJson(
          res,
          preflight.status,
          { error: { code: preflight.code, message: preflight.message } },
          null,
        );
        return;
      }
      res.writeHead(204, {
        "access-control-allow-origin": preflight.origin,
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      res.end();
      return;
    }

    const auth: AuthResult = isProxyRequest(req, pathname)
      ? { ok: true, origin: null }
      : verifyHttpRequest(req, authConfig);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: { code: auth.code, message: auth.message } }, null);
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      const payload: DesktopHealthResponse = {
        ok: true,
        version: DESKTOP_BRIDGE_VERSION,
        pid: process.pid,
        startedAt,
      };
      sendJson(res, 200, payload, auth.origin);
      return;
    }

    if (req.method === "GET" && pathname === "/providers") {
      sendJson(res, 200, registry.getSnapshot(), auth.origin);
      return;
    }

    if (req.method === "POST" && pathname === "/providers/refresh") {
      void registry
        .refreshAll({ forceDiscovery: true })
        .then((snapshot) => {
          broadcastWs({ type: "providers.snapshot", snapshot });
          sendJson(res, 200, snapshot, auth.origin);
        })
        .catch(() => {
          sendJson(
            res,
            500,
            { error: { code: "REFRESH_FAILED", message: "Provider refresh failed." } },
            auth.origin,
          );
        });
      return;
    }

    if (req.method === "GET" && pathname === "/sessions") {
      sendJson(res, 200, { sessions: registry.listSessions() }, auth.origin);
      return;
    }

    const recoveryMatch = /^\/sessions\/([^/]+)\/recovery(\/cancel)?$/.exec(pathname);
    if (recoveryMatch) {
      const sessionId = decodeURIComponent(recoveryMatch[1] ?? "");
      const isCancel = Boolean(recoveryMatch[2]);
      if (req.method === "GET" && !isCancel) {
        const state = recoveryReactor.getState(sessionId);
        if (!state) {
          sendJson(
            res,
            404,
            {
              error: {
                code: "SESSION_NOT_FOUND",
                message: `Session "${sessionId}" was not found.`,
              },
            },
            auth.origin,
          );
          return;
        }
        sendJson(res, 200, state, auth.origin);
        return;
      }
      if (req.method === "POST" && isCancel) {
        void (async () => {
          try {
            const raw = await readBody(req, 16 * 1024);
            const body = raw.trim().length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
            const recoveryId =
              typeof body?.recoveryId === "string" && body.recoveryId.trim().length > 0
                ? body.recoveryId.trim()
                : undefined;
            const state = recoveryReactor.cancelRecovery(sessionId, recoveryId);
            if (!state) {
              sendJson(
                res,
                404,
                {
                  error: {
                    code: "SESSION_NOT_FOUND",
                    message: `Session "${sessionId}" was not found.`,
                  },
                },
                auth.origin,
              );
              return;
            }
            sendJson(res, 200, state, auth.origin);
          } catch {
            sendJson(
              res,
              400,
              { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
              auth.origin,
            );
          }
        })();
        return;
      }
    }

    if (req.method === "GET" && pathname === "/mcp/connectors") {
      sendJson(res, 200, connectorManager.getSnapshot(), auth.origin);
      return;
    }

    if (req.method === "POST" && pathname === "/mcp/connectors") {
      void (async () => {
        try {
          const raw = await readBody(req, 64 * 1024);
          const body = raw.trim().length > 0 ? JSON.parse(raw) : {};
          const parsed = desktopMcpConnectorUpsertRequestSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              {
                error: {
                  code: "INVALID_INPUT",
                  message: parsed.error.issues[0]?.message ?? "Invalid MCP connector config.",
                },
              },
              auth.origin,
            );
            return;
          }
          const status = connectorManager.upsertConnector(parsed.data);
          sendJson(res, 200, status, auth.origin);
        } catch {
          sendJson(
            res,
            400,
            { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
            auth.origin,
          );
        }
      })();
      return;
    }

    if (pathname.startsWith("/mcp/connectors/")) {
      const rest = pathname.slice("/mcp/connectors/".length).split("/");
      const connectorId = decodeURIComponent(rest[0] ?? "");
      const action = rest[1];
      const subAction = rest[2];

      if (req.method === "DELETE" && connectorId && !action) {
        void connectorManager.removeConnector(connectorId).then((removed) => {
          if (!removed) {
            sendJson(
              res,
              404,
              {
                error: {
                  code: "CONNECTOR_NOT_FOUND",
                  message: `MCP connector "${connectorId}" was not found.`,
                },
              },
              auth.origin,
            );
            return;
          }
          sendJson(res, 200, { ok: true, id: connectorId }, auth.origin);
        });
        return;
      }

      if (req.method === "POST" && connectorId && action === "connect" && !subAction) {
        void connectorManager
          .connect(connectorId)
          .then((status) => sendJson(res, 200, status, auth.origin))
          .catch((err: unknown) => {
            sendJson(
              res,
              404,
              {
                error: {
                  code: "CONNECTOR_ERROR",
                  message: err instanceof Error ? err.message : "Failed to connect MCP connector.",
                },
              },
              auth.origin,
            );
          });
        return;
      }

      if (req.method === "POST" && connectorId && action === "disconnect" && !subAction) {
        void connectorManager.disconnect(connectorId).then((status) => {
          if (!status) {
            sendJson(
              res,
              404,
              {
                error: {
                  code: "CONNECTOR_NOT_FOUND",
                  message: `MCP connector "${connectorId}" was not found.`,
                },
              },
              auth.origin,
            );
            return;
          }
          sendJson(res, 200, status, auth.origin);
        });
        return;
      }

      if (req.method === "POST" && connectorId && action === "oauth" && subAction === "start") {
        try {
          const redirectUri = `${boundHttpUrl}/mcp/connectors/oauth/callback`;
          const started = connectorManager.startOAuth(connectorId, redirectUri);
          sendJson(res, 200, started, auth.origin);
        } catch (err) {
          sendJson(
            res,
            400,
            {
              error: {
                code: "CONNECTOR_OAUTH_ERROR",
                message: err instanceof Error ? err.message : "Failed to start connector OAuth.",
              },
            },
            auth.origin,
          );
        }
        return;
      }
    }

    if (req.method === "GET" && pathname === "/usage") {
      const rawProvider = reqUrl.searchParams.get("provider");
      const rawInstanceId = reqUrl.searchParams.get("instanceId");
      const rawForce = reqUrl.searchParams.get("force");
      const parsedProvider = rawProvider ? agentProviderSchema.safeParse(rawProvider) : null;
      if (parsedProvider && !parsedProvider.success) {
        sendJson(
          res,
          400,
          { error: { code: "INVALID_INPUT", message: "Invalid provider query parameter." } },
          auth.origin,
        );
        return;
      }
      const parsedInstance = rawInstanceId
        ? providerInstanceIdSchema.safeParse(rawInstanceId)
        : null;
      if (parsedInstance && !parsedInstance.success) {
        sendJson(
          res,
          400,
          { error: { code: "INVALID_INPUT", message: "Invalid instanceId query parameter." } },
          auth.origin,
        );
        return;
      }
      const force = rawForce === "1" || rawForce === "true";
      void buildUsageResponse({
        provider: parsedProvider?.data,
        instanceId: parsedInstance?.data,
        force,
      })
        .then((usage) => {
          sendJson(res, 200, usage, auth.origin);
        })
        .catch(() => {
          sendJson(
            res,
            500,
            { error: { code: "USAGE_FETCH_FAILED", message: "Failed to fetch provider usage." } },
            auth.origin,
          );
        });
      return;
    }

    if (req.method === "POST" && pathname === "/usage/refresh") {
      void (async () => {
        try {
          const raw = await readBody(req, 16 * 1024);
          const body = raw.trim().length > 0 ? JSON.parse(raw) : {};
          const parsed = desktopUsageRefreshRequestSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              { error: { code: "INVALID_INPUT", message: "Invalid usage refresh request." } },
              auth.origin,
            );
            return;
          }
          const usage = await buildUsageResponse({
            provider: parsed.data.provider,
            instanceId: parsed.data.instanceId,
            force: parsed.data.force ?? true,
          });
          broadcastWs({
            type: "usage.snapshot",
            snapshots: usage.snapshots,
            analytics: usage.analytics,
            fetchedAt: usage.fetchedAt,
          });
          sendJson(res, 200, usage, auth.origin);
        } catch {
          sendJson(
            res,
            400,
            { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
            auth.origin,
          );
        }
      })();
      return;
    }

    if (req.method === "GET" && pathname === "/mcp/status") {
      const projectId = reqUrl.searchParams.get("projectId")?.trim() ?? "";
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) {
        sendJson(
          res,
          400,
          { error: { code: "INVALID_INPUT", message: "Valid projectId query param is required." } },
          auth.origin,
        );
        return;
      }
      sendJson(res, 200, mcpManager.getStatus(projectId), auth.origin);
      return;
    }

    if (req.method === "POST" && pathname === "/mcp/oauth/start") {
      void (async () => {
        try {
          const raw = await readBody(req, 32 * 1024);
          const parsed = desktopMcpConnectRequestSchema.safeParse(JSON.parse(raw));
          if (!parsed.success) {
            sendJson(
              res,
              400,
              { error: { code: "INVALID_INPUT", message: "Invalid MCP connect request." } },
              auth.origin,
            );
            return;
          }
          const result = await mcpManager.startConnect({
            ...parsed.data,
            redirectUri: `${boundHttpUrl}/mcp/oauth/callback`,
          });
          sendJson(res, 200, result, auth.origin);
        } catch (err) {
          sendJson(
            res,
            502,
            {
              error: {
                code: "MCP_OAUTH_FAILED",
                message: err instanceof Error ? err.message.slice(0, 300) : "MCP OAuth failed.",
              },
            },
            auth.origin,
          );
        }
      })();
      return;
    }

    if (req.method === "POST" && pathname === "/mcp/oauth/approve") {
      void (async () => {
        const fail = (status: number, code: string, message: string) =>
          sendJson(res, status, { error: { code, message } }, auth.origin);
        try {
          const body: unknown = JSON.parse(await readBody(req, 32 * 1024));
          const parsed = desktopMcpApproveRequestSchema.safeParse(body);
          if (!parsed.success) {
            fail(400, "INVALID_INPUT", "Invalid MCP approval request.");
            return;
          }
          sendJson(res, 200, await mcpManager.approveInApp(parsed.data), auth.origin);
        } catch (err) {
          const message = err instanceof Error ? err.message.slice(0, 300) : "MCP OAuth failed.";
          fail(502, "MCP_OAUTH_FAILED", message);
        }
      })();
      return;
    }

    if (req.method === "POST" && pathname === "/mcp/disconnect") {
      void (async () => {
        try {
          const raw = await readBody(req, 16 * 1024);
          const parsed = desktopMcpDisconnectRequestSchema.safeParse(JSON.parse(raw));
          if (!parsed.success) {
            sendJson(
              res,
              400,
              { error: { code: "INVALID_INPUT", message: "Invalid MCP disconnect request." } },
              auth.origin,
            );
            return;
          }
          const status = mcpManager.disconnect(parsed.data.projectId);
          sendJson(res, 200, status, auth.origin);
        } catch {
          sendJson(
            res,
            400,
            { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
            auth.origin,
          );
        }
      })();
      return;
    }

    if (pathname.startsWith("/mcp/proxy/") && req.method !== "POST") {
      // MCP clients probe with GET for a server stream; 405 is how a server says it has none.
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }

    if (req.method === "POST" && pathname.startsWith("/mcp/proxy/")) {
      const projectId = decodeURIComponent(pathname.slice("/mcp/proxy/".length));
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) {
        sendJson(
          res,
          400,
          { error: { code: "INVALID_INPUT", message: "Invalid projectId in MCP proxy route." } },
          auth.origin,
        );
        return;
      }
      void (async () => {
        try {
          const active = await mcpManager.getValidAccessToken(projectId);
          if (!active) {
            sendJson(
              res,
              401,
              {
                error: {
                  code: "MCP_NOT_CONNECTED",
                  message: "ZeroCanvas MCP is not connected for this project.",
                },
              },
              auth.origin,
            );
            return;
          }
          const body = await readBody(req, DESKTOP_MAX_WS_MESSAGE_BYTES);
          const forwardHeaders: Record<string, string> = {
            authorization: `Bearer ${active.accessToken}`,
            "content-type": "application/json",
            accept:
              typeof req.headers.accept === "string"
                ? req.headers.accept
                : "application/json, text/event-stream",
          };
          const mcpSessionHeader = req.headers["mcp-session-id"];
          if (typeof mcpSessionHeader === "string" && mcpSessionHeader.length > 0) {
            forwardHeaders["mcp-session-id"] = mcpSessionHeader;
          }

          const upstream = await mcpManager.fetchImpl(`${active.mcpUrl}/mcp`, {
            method: "POST",
            headers: forwardHeaders,
            body,
          });
          const resHeaders: Record<string, string> = {
            "content-type": upstream.headers.get("content-type") ?? "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          };
          const upstreamSession = upstream.headers.get("mcp-session-id");
          if (upstreamSession) {
            resHeaders["mcp-session-id"] = upstreamSession;
          }
          const resBody = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, resHeaders);
          res.end(resBody);
        } catch (err) {
          sendJson(
            res,
            502,
            {
              error: {
                code: "MCP_PROXY_ERROR",
                message: err instanceof Error ? err.message.slice(0, 300) : "MCP proxy failed.",
              },
            },
            auth.origin,
          );
        }
      })();
      return;
    }

    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Route not found." } }, auth.origin);
  });

  server.on("upgrade", (req, socket: Socket, head) => {
    const pathname = pathnameOf(req);
    if (pathname !== "/ws") {
      rejectUpgrade(socket, 404, "NOT_FOUND", "WebSocket route not found.");
      return;
    }
    const auth = verifyWsUpgrade(req, authConfig, DESKTOP_WS_PROTOCOL);
    if (!auth.ok) {
      rejectUpgrade(socket, auth.status, auth.code, auth.message);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const requestedPort = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, DESKTOP_LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || addr.address !== DESKTOP_LOOPBACK_HOST) {
    server.close();
    throw new Error(`Desktop server failed to bind strictly to ${DESKTOP_LOOPBACK_HOST}.`);
  }

  const httpUrl = `http://${DESKTOP_LOOPBACK_HOST}:${addr.port}`;
  const wsUrl = `ws://${DESKTOP_LOOPBACK_HOST}:${addr.port}/ws`;
  boundHttpUrl = httpUrl;

  let closed = false;
  let closing: Promise<void> | undefined;
  /** Every caller waits for the same shutdown, so none exits the process before agents stop. */
  const close = () => {
    closing ??= shutDown();
    return closing;
  };
  const shutDown = async () => {
    closed = true;
    unsubscribeRegistry();
    unsubscribeMcp();
    unsubscribeAccounts();
    unsubscribeRecovery();
    recoveryReactor.dispose();
    await Promise.all([registry.stopAll(), connectorManager.stopAll()]);
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  };

  if (options.autoDetectOnStart) {
    const publish = (snapshot: DesktopProvidersSnapshot) => {
      if (!closed) broadcastWs({ type: "providers.snapshot", snapshot });
    };
    void registry.refreshAll({ onQuickChecks: publish }).then(publish);
  }

  return {
    host: DESKTOP_LOOPBACK_HOST,
    port: addr.port,
    httpUrl,
    wsUrl,
    registry,
    mcpManager,
    connectorManager,
    usageRegistry,
    tokenAnalytics,
    recoveryReactor,
    close,
  };
}
