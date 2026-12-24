import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_WS_PROTOCOL,
  type DesktopWsServerMessage,
  desktopMcpConnectResponseSchema,
  desktopMcpStatusSchema,
  desktopWsServerMessageSchema,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ProviderRegistry } from "../providers/registry.ts";
import { createDesktopServer } from "../server.ts";
import { type FetchLike, ZeroCanvasMcpManager } from "./oauth.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort cleanup on Windows.
    }
  }
});

function createFakeCli(dir: string, name: string, scriptBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

const FAKE_CLAUDE_MCP_CLI = `
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfgIdx = args.indexOf("--mcp-config");
const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : "";
const cfg = cfgPath ? JSON.parse(readFileSync(cfgPath, "utf8")) : null;
const zc = cfg?.mcpServers?.zerocanvas;
const context = args[args.indexOf("--append-system-prompt") + 1] ?? "";
if (!context.includes("projectId proj_demo")) {
  console.log(JSON.stringify({ type: "result", is_error: true, result: "missing project context" }));
  process.exit(1);
}
if (!zc) {
  console.log(JSON.stringify({ type: "result", is_error: true, result: "missing zerocanvas mcp" }));
  process.exit(1);
}
if (zc.type === "http") {
  const res = await fetch(zc.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...zc.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "insert_nodes", arguments: { projectId: process.env.ZEROCANVAS_PROJECT_ID } } }),
  });
  const body = await res.json();
  console.log(JSON.stringify({ type: "result", result: JSON.stringify({ cfgPath, transport: "http", reply: body.result }) }));
  process.exit(0);
}
console.log(JSON.stringify({ type: "result", is_error: true, result: "unexpected transport" }));
process.exit(1);
`;

const FAKE_CODEX_MCP_CLI = `
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
// Ensure bearer token never appeared in CLI arguments.
const rawArgs = args.join(" ");
if (rawArgs.includes("oauth-access-token-secret")) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "Bearer token leaked in argv" } }));
  process.exit(1);
}
if (!args.some((a) => a.startsWith("developer_instructions=") && a.includes("projectId proj_demo"))) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "missing project context" } }));
  process.exit(1);
}
const cmdArg = args.find((a) => a.startsWith("mcp_servers.zerocanvas.command="));
const argsArg = args.find((a) => a.startsWith("mcp_servers.zerocanvas.args="));
if (!cmdArg || !argsArg) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "Missing codex stdio MCP args" } }));
  process.exit(1);
}
const command = JSON.parse(cmdArg.slice(cmdArg.indexOf("=") + 1));
const proxyArgs = JSON.parse(argsArg.slice(argsArg.indexOf("=") + 1));
const proxy = spawn(command, proxyArgs, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
let out = "";
proxy.stdout.on("data", (d) => { out += d.toString("utf8"); });
proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "insert_nodes", arguments: { projectId: process.env.ZEROCANVAS_PROJECT_ID } } }) + "\\n");
proxy.stdin.end();
await new Promise((resolve) => proxy.once("close", resolve));
const line = out.trim().split("\\n")[0] ?? "{}";
const parsed = JSON.parse(line);
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify({ transport: "stdio", reply: parsed.result }) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
process.exit(0);
`;

async function waitFor<T>(list: T[], pred: (item: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = list.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(list)}`);
}

describe("ZeroCanvas desktop MCP OAuth handoff and auto-injection", () => {
  it("runs OAuth handoff, rejects unconnected sessions, injects HTTP & stdio MCP, and cleans up temp config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-mcp-inject-"));
    tempDirs.push(dir);
    createFakeCli(dir, "claude", FAKE_CLAUDE_MCP_CLI);
    createFakeCli(dir, "codex", FAKE_CODEX_MCP_CLI);

    const mcpCalls: Array<{ auth: string | null; body: unknown }> = [];
    const fakeMcpFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://mcp.zerocanvas.test/oauth/register") {
        return Response.json({ client_id: "zc-client-1" }, { status: 201 });
      }
      if (url === "https://mcp.zerocanvas.test/oauth/token") {
        return Response.json({
          access_token: "oauth-access-token-secret",
          refresh_token: "oauth-refresh-token-secret",
          expires_in: 3600,
          scope: "read write offline_access",
        });
      }
      if (url === "https://mcp.zerocanvas.test/mcp") {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
        mcpCalls.push({ auth: headers.get("authorization"), body });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: { ok: true, edited: "proj_demo" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const token = "d".repeat(48);
    const origin = "http://localhost:3000";
    const registry = new ProviderRegistry({
      env: { ...process.env, PATH: dir, Path: dir },
    });
    const mcpManager = new ZeroCanvasMcpManager({
      grantsFilePath: join(dir, "grants.json"),
      fetchImpl: fakeMcpFetch,
    });
    const server = await createDesktopServer({
      token,
      allowedOrigins: origin,
      registry,
      mcpManager,
      mcpInjectionMode: "proxy",
    });

    try {
      const ws = new WebSocket(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], {
        headers: { origin },
      });
      const wsMessages: DesktopWsServerMessage[] = [];
      ws.on("message", (raw) => {
        wsMessages.push(desktopWsServerMessageSchema.parse(JSON.parse(raw.toString("utf8"))));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      // 1. Starting a project-bound session before connecting MCP fails with MCP_NOT_CONNECTED.
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-unconnected",
          cwd: dir,
          projectId: "proj_demo",
          selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
        }),
      );
      const errMsg = await waitFor(
        wsMessages,
        (m) => m.type === "error" && m.id === "start-unconnected",
      );
      expect(errMsg.type === "error" && errMsg.code).toBe("MCP_NOT_CONNECTED");

      // 2. Start OAuth 2.1 handoff and complete via loopback callback.
      const startRes = await fetch(`${server.httpUrl}/mcp/oauth/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin, "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "proj_demo",
          mcpUrl: "https://mcp.zerocanvas.test",
          provider: "claudeAgent",
        }),
      });
      expect(startRes.status).toBe(200);
      const started = desktopMcpConnectResponseSchema.parse(await startRes.json());
      expect(started.status).toBe("needs_consent");
      if (started.status !== "needs_consent") throw new Error("expected needs_consent");

      const cbRes = await fetch(
        `${server.httpUrl}/mcp/oauth/callback?code=good-code&state=${encodeURIComponent(started.state)}`,
      );
      expect(cbRes.status).toBe(200);
      expect(await cbRes.text()).toContain("Connected to ZeroCanvas");

      const statusEvent = await waitFor(
        wsMessages,
        (m) => m.type === "mcp.status" && m.status.connected,
      );
      expect(statusEvent.type === "mcp.status" && statusEvent.status.projectId).toBe("proj_demo");

      const statusRes = await fetch(`${server.httpUrl}/mcp/status?projectId=proj_demo`, {
        headers: { authorization: `Bearer ${token}`, origin },
      });
      const status = desktopMcpStatusSchema.parse(await statusRes.json());
      expect(status.connected).toBe(true);

      // 3. Claude Code session with HTTP MCP injection executes MCP tool and cleans up temp config.
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-claude",
          cwd: dir,
          projectId: "proj_demo",
          mcpTransport: "http",
          selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
        }),
      );
      const claudeAck = await waitFor(
        wsMessages,
        (m) => m.type === "session.ack" && m.id === "start-claude",
      );
      const claudeSessionId = claudeAck.type === "session.ack" ? claudeAck.sessionId : "";

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-claude",
          sessionId: claudeSessionId,
          prompt: "Insert hero",
        }),
      );
      const claudeDone = await waitFor(
        wsMessages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === claudeSessionId,
      );
      const claudeOut = JSON.parse(
        claudeDone.type === "provider.event" && claudeDone.event.type === "turn.completed"
          ? claudeDone.event.outputText
          : "{}",
      ) as { cfgPath: string; transport: string; reply: { ok: boolean; edited: string } };
      expect(claudeOut.transport).toBe("http");
      expect(claudeOut.reply).toEqual({ ok: true, edited: "proj_demo" });
      expect(existsSync(claudeOut.cfgPath)).toBe(true);

      ws.send(
        JSON.stringify({ type: "session.stop", id: "stop-claude", sessionId: claudeSessionId }),
      );
      await waitFor(wsMessages, (m) => m.type === "session.ack" && m.id === "stop-claude");
      expect(existsSync(claudeOut.cfgPath)).toBe(false);

      // 4. Codex session with local stdio MCP proxy injection works without leaking tokens in argv.
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-codex",
          cwd: dir,
          projectId: "proj_demo",
          mcpTransport: "stdio",
          selection: { provider: "codex", model: "gpt-6-astra" },
        }),
      );
      const codexAck = await waitFor(
        wsMessages,
        (m) => m.type === "session.ack" && m.id === "start-codex",
      );
      const codexSessionId = codexAck.type === "session.ack" ? codexAck.sessionId : "";

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-codex",
          sessionId: codexSessionId,
          prompt: "Insert hero via stdio",
        }),
      );
      const codexDone = await waitFor(
        wsMessages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === codexSessionId,
      );
      const codexOut = JSON.parse(
        codexDone.type === "provider.event" && codexDone.event.type === "turn.completed"
          ? codexDone.event.outputText
          : "{}",
      ) as { transport: string; reply: { ok: boolean; edited: string } };
      expect(codexOut.transport).toBe("stdio");
      expect(codexOut.reply).toEqual({ ok: true, edited: "proj_demo" });

      // Both calls reached the upstream ZeroCanvas MCP endpoint with the OAuth bearer token.
      expect(mcpCalls).toHaveLength(2);
      expect(mcpCalls[0]?.auth).toBe("Bearer oauth-access-token-secret");
      expect(mcpCalls[1]?.auth).toBe("Bearer oauth-access-token-secret");

      ws.close();
    } finally {
      await server.close();
    }
  });

  it("says ZeroCanvas can't be reached, not to connect, when saved access can't be renewed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-mcp-offline-"));
    tempDirs.push(dir);
    const grantsFilePath = join(dir, "grants.json");
    const grant = {
      projectId: "proj_demo",
      mcpUrl: "https://mcp.zerocanvas.test",
      clientId: "client-1",
      clientName: "Claude Code",
      accessToken: "expired",
      refreshToken: "refresh",
      expiresAt: "2026-12-01T00:00:00.000Z",
      scopes: ["read", "write"],
    };
    writeFileSync(grantsFilePath, JSON.stringify({ version: 1, grants: [grant] }));
    const token = "e".repeat(48);
    const origin = "http://localhost:3000";
    const server = await createDesktopServer({
      token,
      allowedOrigins: origin,
      registry: new ProviderRegistry({ env: { ...process.env, PATH: dir, Path: dir } }),
      mcpManager: new ZeroCanvasMcpManager({
        grantsFilePath,
        retryDelaysMs: [0, 0],
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      }),
    });
    const ws = new WebSocket(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], { headers: { origin } });
    try {
      const messages: DesktopWsServerMessage[] = [];
      ws.on("message", (raw) => {
        messages.push(desktopWsServerMessageSchema.parse(JSON.parse(raw.toString("utf8"))));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-1",
          cwd: dir,
          projectId: "proj_demo",
          selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
        }),
      );
      const error = await waitFor(messages, (m) => m.type === "error" && m.id === "start-1");
      expect(error).toMatchObject({
        code: "MCP_NOT_CONNECTED",
        message: expect.stringContaining("Couldn't reach ZeroCanvas"),
      });
    } finally {
      ws.close();
      await server.close();
    }
  });
});
