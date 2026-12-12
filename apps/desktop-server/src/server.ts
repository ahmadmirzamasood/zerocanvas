/**
 * Embedded loopback HTTP + WebSocket server for ZeroCanvas Desktop (P11-3).
 *
 * Strictly binds to `127.0.0.1` on an ephemeral port (by default `0`). Every HTTP endpoint and
 * WebSocket upgrade requires the per-launch bearer token and rejects foreign `Origin` headers.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  DESKTOP_BRIDGE_VERSION,
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_MAX_WS_MESSAGE_BYTES,
  DESKTOP_WS_PROTOCOL,
  type DesktopHealthResponse,
  type DesktopWsServerMessage,
  desktopWsClientMessageSchema,
} from "@zerocanvas/protocol";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import {
  type AuthConfig,
  parseAllowedOrigins,
  verifyCorsPreflight,
  verifyHttpRequest,
  verifyWsUpgrade,
} from "./auth.ts";
import { ProviderRegistry } from "./providers/registry.ts";

export type DesktopServerOptions = {
  token: string;
  allowedOrigins: string | readonly string[];
  /** Ephemeral port by default (`0`). */
  port?: number;
  /** When true, requests without an `Origin` header are also rejected with 403. */
  requireOrigin?: boolean;
  /** Optional provider registry (created with defaults when omitted). */
  registry?: ProviderRegistry;
  /** Run startup binary/auth auto-detection when the server starts. */
  autoDetectOnStart?: boolean;
};

export type DesktopServerHandle = {
  host: typeof DESKTOP_LOOPBACK_HOST;
  port: number;
  httpUrl: string;
  wsUrl: string;
  registry: ProviderRegistry;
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

function pathnameOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", `http://${DESKTOP_LOOPBACK_HOST}`).pathname;
  } catch {
    return "/";
  }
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

          if (msg.type === "session.start") {
            const adapter = registry.getAdapter(msg.selection.provider);
            if (!adapter) {
              sendWs(ws, {
                type: "error",
                id: msg.id,
                code: "PROVIDER_UNSUPPORTED",
                message: `No runtime adapter registered for provider "${msg.selection.provider}".`,
              });
              return;
            }
            const summary = await adapter.startSession({
              cwd: msg.cwd,
              selection: msg.selection,
              binaryPath: msg.binaryPath,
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
            const { turnId } = await adapter.sendTurn({
              sessionId: msg.sessionId,
              prompt: msg.prompt,
              selection: msg.selection,
            });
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
            await adapter.interruptTurn(msg.sessionId, msg.turnId);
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
            await adapter.stopSession(msg.sessionId);
            sendWs(ws, { type: "session.ack", id: msg.id, sessionId: msg.sessionId });
          }
        } catch (err) {
          sendWs(ws, {
            type: "error",
            id: msg.id,
            code: "RUNTIME_ERROR",
            message: err instanceof Error ? err.message.slice(0, 500) : "Runtime request failed.",
          });
        }
      })();
    });
  });

  const server = createServer((req, res) => {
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
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      res.end();
      return;
    }

    const auth = verifyHttpRequest(req, authConfig);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: { code: auth.code, message: auth.message } }, null);
      return;
    }

    const pathname = pathnameOf(req);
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

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    unsubscribeRegistry();
    await registry.stopAll();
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
    void registry.refreshAll().then((snapshot) => {
      if (!closed) broadcastWs({ type: "providers.snapshot", snapshot });
    });
  }

  return {
    host: DESKTOP_LOOPBACK_HOST,
    port: addr.port,
    httpUrl,
    wsUrl,
    registry,
    close,
  };
}
