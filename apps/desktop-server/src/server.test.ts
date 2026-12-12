import {
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_WS_PROTOCOL,
  desktopHealthResponseSchema,
  desktopWsServerMessageSchema,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { generateLaunchToken } from "./auth.ts";
import { createDesktopServer, type DesktopServerHandle } from "./server.ts";

const APP_ORIGIN = "http://localhost:3000";

function nextWsMessage(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    ws.once("message", (raw) => {
      try {
        resolve(JSON.parse(raw.toString()));
      } catch (err) {
        reject(err);
      }
    });
    ws.once("error", reject);
  });
}

function expectWsRejected(
  url: string,
  protocols: string | string[] | undefined,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = protocols
      ? new WebSocket(url, protocols, { headers })
      : new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("Expected WebSocket upgrade to be rejected, but it opened."));
    });
    ws.once("error", () => {
      // Expected after unexpected-response.
    });
  });
}

describe("apps/desktop-server loopback HTTP & WebSocket server", () => {
  let server: DesktopServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("binds strictly to 127.0.0.1 on an ephemeral port and authenticates HTTP requests", async () => {
    const token = generateLaunchToken();
    server = await createDesktopServer({ token, allowedOrigins: [APP_ORIGIN] });

    expect(server.host).toBe(DESKTOP_LOOPBACK_HOST);
    expect(server.port).toBeGreaterThan(0);
    expect(server.httpUrl).toBe(`http://127.0.0.1:${server.port}`);

    // Valid token + allowed origin.
    const okRes = await fetch(`${server.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: APP_ORIGIN },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    const body = desktopHealthResponseSchema.parse(await okRes.json());
    expect(body.ok).toBe(true);
    expect(body.pid).toBe(process.pid);

    // Missing token -> 401.
    const noToken = await fetch(`${server.httpUrl}/health`, {
      headers: { Origin: APP_ORIGIN },
    });
    expect(noToken.status).toBe(401);

    // Invalid token -> 401.
    const badToken = await fetch(`${server.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${"x".repeat(43)}`, Origin: APP_ORIGIN },
    });
    expect(badToken.status).toBe(401);

    // Query-string token -> 401 (never accepted).
    const queryToken = await fetch(`${server.httpUrl}/health?token=${token}`, {
      headers: { Origin: APP_ORIGIN },
    });
    expect(queryToken.status).toBe(401);

    // Foreign origin -> 403 even with valid bearer token.
    const foreign = await fetch(`${server.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();

    // CORS preflight allowed only for configured origins.
    const okPreflight = await fetch(`${server.httpUrl}/health`, {
      method: "OPTIONS",
      headers: { Origin: APP_ORIGIN },
    });
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);

    const badPreflight = await fetch(`${server.httpUrl}/health`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(badPreflight.status).toBe(403);

    // Unknown route still requires auth (401 without token, 404 with token).
    const unauthedMissing = await fetch(`${server.httpUrl}/unknown`);
    expect(unauthedMissing.status).toBe(401);
    const authedMissing = await fetch(`${server.httpUrl}/unknown`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authedMissing.status).toBe(404);
  });

  it("authenticates WebSocket calls via subprotocol or bearer header and rejects invalid/foreign upgrades", async () => {
    const token = generateLaunchToken();
    server = await createDesktopServer({ token, allowedOrigins: [APP_ORIGIN] });

    // Subprotocol auth (browser / Electron renderer path).
    const ws = new WebSocket(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], {
      headers: { Origin: APP_ORIGIN },
    });
    const helloPromise = nextWsMessage(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    // Server selects only the protocol name, never echoing the bearer token back.
    expect(ws.protocol).toBe(DESKTOP_WS_PROTOCOL);
    const hello = desktopWsServerMessageSchema.parse(await helloPromise);
    expect(hello.type).toBe("hello");

    const pongPromise = nextWsMessage(ws);
    ws.send(JSON.stringify({ type: "ping", id: "req-1" }));
    const pong = desktopWsServerMessageSchema.parse(await pongPromise);
    expect(pong).toMatchObject({ type: "pong", id: "req-1" });

    // Invalid payload returns typed error without crashing.
    const errPromise = nextWsMessage(ws);
    ws.send("not-json");
    const errMsg = desktopWsServerMessageSchema.parse(await errPromise);
    expect(errMsg).toMatchObject({ type: "error", code: "INVALID_JSON" });
    ws.close();

    // Authorization header auth (Node / CLI client path).
    const headerWs = new WebSocket(server.wsUrl, {
      headers: { Authorization: `Bearer ${token}`, Origin: APP_ORIGIN },
    });
    const headerHelloPromise = nextWsMessage(headerWs);
    await new Promise<void>((resolve, reject) => {
      headerWs.once("open", () => resolve());
      headerWs.once("error", reject);
    });
    expect(desktopWsServerMessageSchema.parse(await headerHelloPromise).type).toBe("hello");
    headerWs.close();

    // Missing token -> 401.
    expect(await expectWsRejected(server.wsUrl, undefined, { Origin: APP_ORIGIN })).toBe(401);

    // Invalid token -> 401.
    expect(
      await expectWsRejected(server.wsUrl, [DESKTOP_WS_PROTOCOL, "y".repeat(43)], {
        Origin: APP_ORIGIN,
      }),
    ).toBe(401);

    // Foreign origin with valid token -> 403.
    expect(
      await expectWsRejected(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], {
        Origin: "https://evil.example",
      }),
    ).toBe(403);

    // Unknown WS path -> 404.
    expect(
      await expectWsRejected(`ws://127.0.0.1:${server.port}/other`, [DESKTOP_WS_PROTOCOL, token], {
        Origin: APP_ORIGIN,
      }),
    ).toBe(404);
  });
});
