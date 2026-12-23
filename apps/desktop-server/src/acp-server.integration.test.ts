import { rmSync } from "node:fs";
import {
  DESKTOP_WS_PROTOCOL,
  type DesktopWsServerMessage,
  desktopWsServerMessageSchema,
} from "@zerocanvas/protocol";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { ZeroCanvasMcpManager } from "./mcp/oauth.ts";
import { createFakeAcpCli } from "./providers/fake-acp-cli.fixture.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { createDesktopServer } from "./server.ts";

it("gives an ACP agent a key that opens only its project's tools, and relays the user's approval", async () => {
  const cli = createFakeAcpCli({ httpMcp: true });
  let projectToken = "project-token-1";
  const upstream: Array<string | null> = [];
  class ConnectedMcpManager extends ZeroCanvasMcpManager {
    override async getValidAccessToken() {
      return {
        accessToken: projectToken,
        mcpUrl: "https://mcp.zerocanvas.test",
        clientName: "Antigravity" as const,
        scopes: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    }
  }
  const token = "d".repeat(48);
  const origin = "http://localhost:3000";
  const server = await createDesktopServer({
    token,
    allowedOrigins: origin,
    registry: new ProviderRegistry({
      providerConfigs: { antigravity: { binaryPath: cli.binaryPath, env: cli.env } },
    }),
    mcpManager: new ConnectedMcpManager({
      fetchImpl: async (_url, init) => {
        upstream.push(new Headers(init?.headers).get("authorization"));
        return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      },
    }),
  });
  const ws = new WebSocket(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], { headers: { origin } });
  const received: DesktopWsServerMessage[] = [];
  ws.on("message", (raw) => {
    received.push(desktopWsServerMessageSchema.parse(JSON.parse(raw.toString())));
  });
  const next = async <T>(
    pick: (m: DesktopWsServerMessage) => T | undefined | false,
  ): Promise<T> => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      for (const message of received) {
        const found = pick(message);
        if (found) return found;
      }
      if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(received)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  try {
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(
      JSON.stringify({
        type: "session.start",
        id: "x",
        cwd: cli.dir,
        projectId: "p1",
        selection: { provider: "cursor", model: "cursor-default" },
      }),
    );
    expect(await next((m) => m.type === "error" && m.id === "x" && m.code)).toBe(
      "PROVIDER_UNSUPPORTED",
    );
    const selection = { provider: "antigravity", model: "antigravity-default" };
    ws.send(
      JSON.stringify({ type: "session.start", id: "s", cwd: cli.dir, projectId: "p1", selection }),
    );
    const sessionId = await next((m) => m.type === "session.ack" && m.id === "s" && m.sessionId);

    const servers = cli.messages().find((m) => m.method === "session/new")?.params
      ?.mcpServers as Array<{ url: string; headers: Array<{ value: string }> }>;
    const url = servers[0]?.url ?? "";
    const authorization = servers[0]?.headers[0]?.value ?? "";
    expect(url).toBe(`${server.httpUrl}/mcp/proxy/p1`);
    expect(authorization).not.toContain(token);
    expect(authorization).not.toContain("project-token");

    const call = (target: string, init: RequestInit = {}) =>
      fetch(target, {
        method: "POST",
        body: "{}",
        ...init,
        headers: { authorization, ...init.headers },
      });
    expect((await call(url)).status).toBe(200);
    projectToken = "project-token-2";
    expect((await call(url)).status).toBe(200);
    expect(upstream).toEqual(["Bearer project-token-1", "Bearer project-token-2"]);
    expect((await call(url, { method: "GET", body: undefined })).status).toBe(405);
    expect((await call(url, { headers: { origin } })).status).toBe(401);
    expect((await call(`${server.httpUrl}/mcp/proxy/p2`)).status).toBe(401);
    expect((await call(`${server.httpUrl}/providers/refresh`)).status).toBe(401);

    ws.send(JSON.stringify({ type: "session.send_turn", id: "t", sessionId, prompt: "APPROVAL" }));
    const requestId = await next(
      (m) =>
        m.type === "provider.event" &&
        m.event.type === "turn.approval_requested" &&
        m.event.requestId,
    );
    ws.send(
      JSON.stringify({
        type: "session.respond_approval",
        id: "a",
        sessionId,
        requestId,
        decision: "approve",
      }),
    );
    const output = await next(
      (m) => m.type === "provider.event" && m.event.type === "turn.completed" && m.event.outputText,
    );
    expect(output).toBe("Permission yes-1");
  } finally {
    ws.close();
    await server.close();
    rmSync(cli.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
