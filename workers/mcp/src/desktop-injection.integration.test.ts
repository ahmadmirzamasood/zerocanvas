/**
 * P11-5 end-to-end integration test:
 * Spawns the real `apps/desktop-server` loopback daemon alongside real `workers/mcp`,
 * `workers/agent` (`AgentTools`), and `workers/realtime` (`ProjectRoom`) in workerd (real D1 + KV).
 *
 * Verifies:
 * 1. Project-scoped OAuth 2.1 grant handoff from `apps/desktop-server` → `workers/mcp` → `/mcp/consent` → callback.
 * 2. Automatic `zerocanvas` MCP server injection (HTTP bearer for Claude Code + local stdio proxy for Codex).
 * 3. Live local agent turn executing `insert_nodes` through `workers/mcp` → `AgentTools` → `ProjectRoom`,
 *    mutating the active project's Loro document, metering Free weekly MCP calls, audit-logging `mcp.write`,
 *    blocking out-of-scope projects, and enforcing the Free weekly quota ceiling.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitFor, METRICS, usagePeriod } from "@zerocanvas/billing";
import { createDb, type D1Binding, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import type { ProjectDocument } from "@zerocanvas/model";
import {
  DESKTOP_WS_PROTOCOL,
  type DesktopServerReady,
  type DesktopWsServerMessage,
  desktopMcpConnectResponseSchema,
  desktopServerReadySchema,
  desktopWsServerMessageSchema,
  signMcpConsentGrant,
  verifyMcpConsentRequest,
} from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const SECRET = "p11-5-desktop-mcp-integration-secret-0123456789";
const APP = "http://app.test";
const DESKTOP_TOKEN = "e".repeat(48);
const DESKTOP_ORIGIN = "http://localhost:3000";

const harness = createTestHarness({
  root: join(import.meta.dirname, "..", ".."),
  workers: [
    {
      configPath: "mcp/wrangler.jsonc",
      secrets: { ROOM_TOKEN_SECRET: SECRET },
      vars: { ZEROCANVAS_MCP_URL: "http://127.0.0.1:8789", ZEROCANVAS_APP_URL: APP },
    },
    { configPath: "agent/wrangler.jsonc", secrets: { ROOM_TOKEN_SECRET: SECRET } },
    { configPath: "realtime/wrangler.jsonc", secrets: { ROOM_TOKEN_SECRET: SECRET } },
  ],
});

let env: Env;
let db: ReturnType<typeof createDb>;
let mcpBridgeServer: Server | null = null;
let mcpBridgeUrl = "";
let tempDir = "";
const ids = { wsA: "", projX: "", projY: "" };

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

const FAKE_CLAUDE_E2E = `
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfgIdx = args.indexOf("--mcp-config");
const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : "";
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const zc = cfg.mcpServers.zerocanvas;
const prompt = readFileSync(0, "utf8");
const targetProjectId = prompt.startsWith("OTHER:") ? prompt.slice(6) : process.env.ZEROCANVAS_PROJECT_ID;

const res = await fetch(zc.url, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...zc.headers,
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "insert_nodes",
      arguments: {
        projectId: targetProjectId,
        parentId: "home-body",
        jsx: '<Text name="Desktop MCP Hero">Built by local Claude</Text>',
      },
    },
  }),
});
const raw = await res.text();
const json = raw.startsWith("{") ? raw : (raw.split("\\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "{}");
console.log(JSON.stringify({ type: "result", result: json }));
process.exit(0);
`;

const FAKE_CODEX_E2E = `
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const cmdArg = args.find((a) => a.startsWith("mcp_servers.zerocanvas.command="));
const argsArg = args.find((a) => a.startsWith("mcp_servers.zerocanvas.args="));
const command = JSON.parse(cmdArg.slice(cmdArg.indexOf("=") + 1));
const proxyArgs = JSON.parse(argsArg.slice(argsArg.indexOf("=") + 1));

const proxy = spawn(command, proxyArgs, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
let out = "";
proxy.stdout.on("data", (d) => { out += d.toString("utf8"); });
proxy.stdin.write(JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: {
    name: "insert_nodes",
    arguments: {
      projectId: process.env.ZEROCANVAS_PROJECT_ID,
      parentId: "home-body",
      jsx: '<Text name="Desktop Stdio Codex">Built via local stdio proxy</Text>',
    },
  },
}) + "\\n");
proxy.stdin.end();
await new Promise((resolve) => proxy.once("close", resolve));
const line = out.trim().split("\\n")[0] ?? "{}";
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: line } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
process.exit(0);
`;

async function roomDoc(pid: string): Promise<ProjectDocument> {
  const agentEnv = (await harness.getWorker("zerocanvas-agent-dev").getEnv()) as unknown as {
    PROJECT_ROOM: DurableObjectNamespace;
  };
  const stub = agentEnv.PROJECT_ROOM.getByName(pid) as unknown as {
    agentDocument(c: unknown): Promise<ProjectDocument>;
  };
  return stub.agentDocument({
    v: 1,
    sub: "alice",
    ws: ids.wsA,
    pid,
    role: "owner",
    plan: "free",
    ev: true,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  });
}

async function startDesktopServerProcess(cliDir: string): Promise<{
  ready: DesktopServerReady;
  stop: () => Promise<void>;
}> {
  const entryPath = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "apps",
    "desktop-server",
    "src",
    "index.ts",
  );
  const child = spawn(process.execPath, [entryPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // An empty home, so the usage scan doesn't read this computer's real agent history.
      HOME: cliDir,
      USERPROFILE: cliDir,
      PATH: `${cliDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      Path: `${cliDir}${process.platform === "win32" ? ";" : ":"}${process.env.Path ?? ""}`,
      ZEROCANVAS_DESKTOP_TOKEN: DESKTOP_TOKEN,
      ZEROCANVAS_DESKTOP_ALLOWED_ORIGINS: DESKTOP_ORIGIN,
      ZEROCANVAS_DESKTOP_CACHE_DIR: join(cliDir, "cache"),
    },
  });

  let stderr = "";
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });

  const ready = await new Promise<DesktopServerReady>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error(`Desktop server startup timed out. stderr: ${stderr}`)),
      15_000,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        clearTimeout(timer);
        try {
          resolve(desktopServerReadySchema.parse(JSON.parse(line)));
        } catch (err) {
          reject(err);
        }
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Desktop server exited early (${code}). stderr: ${stderr}`));
    });
  });

  return {
    ready,
    stop: async () => {
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function waitForWs<T>(list: T[], pred: (item: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = list.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for WS message. Got: ${JSON.stringify(list)}`);
}

beforeAll(async () => {
  await harness.listen();
  const worker = harness.getWorker();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as Env;
  const d1 = env.DB as unknown as D1Binding;
  db = createDb(d1);

  await insertTestUser(d1, { id: "alice", email: "alice@example.com", name: "Alice" });
  const ws = await workspacesRepo(db).ensurePersonal({ userId: "alice", name: "Alice" });
  ids.wsA = ws.id;
  ids.projX = (
    await forWorkspace(db, ws.id).projects.create({
      name: "Project X",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "alice",
    })
  ).id;
  ids.projY = (
    await forWorkspace(db, ws.id).projects.create({
      name: "Project Y",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "alice",
    })
  ).id;

  // Expose the workerd MCP worker on a real loopback HTTP port so `apps/desktop-server` and
  // spawned local CLIs communicate over real HTTP.
  mcpBridgeServer = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const headers: [string, string][] = [];
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.push([k, item]);
        } else {
          headers.push([k, v]);
        }
      }
      const target = `http://127.0.0.1:8789${req.url ?? "/"}`;
      const upstream = await harness.fetch(target, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
      const outHeaders: Record<string, string | string[]> = {};
      upstream.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        outHeaders[key] = value;
      });
      const setCookies = upstream.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        outHeaders["set-cookie"] = setCookies;
      }
      res.writeHead(upstream.status, outHeaders);
      res.end(Buffer.from(await upstream.arrayBuffer()));
    })();
  });
  await new Promise<void>((resolve) => mcpBridgeServer?.listen(0, "127.0.0.1", () => resolve()));
  const addr = mcpBridgeServer.address() as AddressInfo;
  mcpBridgeUrl = `http://127.0.0.1:${addr.port}`;

  tempDir = mkdtempSync(join(tmpdir(), "zc-p11-5-e2e-"));
  createFakeCli(tempDir, "claude", FAKE_CLAUDE_E2E);
  createFakeCli(tempDir, "codex", FAKE_CODEX_E2E);
}, 180_000);

afterAll(async () => {
  if (mcpBridgeServer) {
    await new Promise<void>((resolve) => mcpBridgeServer?.close(() => resolve()));
  }
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort cleanup on Windows.
    }
  }
  await harness.close();
});

describe("P11-5 desktop ZeroCanvas MCP auto-injection end-to-end", () => {
  it("completes OAuth handoff, edits ProjectRoom via HTTP and stdio MCP, audits mcp.write, and enforces Free weekly quota", async () => {
    const desktop = await startDesktopServerProcess(tempDir);
    const ws = new WebSocket(desktop.ready.wsUrl, [DESKTOP_WS_PROTOCOL, DESKTOP_TOKEN]);
    const messages: DesktopWsServerMessage[] = [];
    ws.addEventListener("message", (ev) => {
      messages.push(desktopWsServerMessageSchema.parse(JSON.parse(String(ev.data))));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
      });

      // 1. Start OAuth 2.1 handoff on desktop-server for Project X.
      const startRes = await fetch(`${desktop.ready.httpUrl}/mcp/oauth/start`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${DESKTOP_TOKEN}`,
          origin: DESKTOP_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: ids.projX,
          mcpUrl: mcpBridgeUrl,
          provider: "claudeAgent",
        }),
      });
      expect(startRes.status).toBe(200);
      const started = desktopMcpConnectResponseSchema.parse(await startRes.json());
      expect(started.status).toBe("needs_consent");
      if (started.status !== "needs_consent") throw new Error("expected needs_consent");

      // 2. Follow `/authorize` on workers/mcp, sign `/mcp/consent` grant for Project X only, and complete callback.
      const authRes = await fetch(started.authUrl, { redirect: "manual" });
      expect(authRes.status).toBe(302);
      const consentCookie = authRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      const consentUrl = new URL(authRes.headers.get("location") ?? "");
      const consentReq = await verifyMcpConsentRequest(
        consentUrl.searchParams.get("request") ?? "",
        SECRET,
      );
      expect(consentReq).not.toBeNull();
      if (!consentReq) throw new Error("missing consent request");

      const signedGrant = await signMcpConsentGrant(
        {
          allow: true,
          rid: consentReq.rid,
          sub: "alice",
          ws: ids.wsA,
          projects: [ids.projX],
          scopes: ["read", "write"],
        },
        SECRET,
      );
      const workerCb = await fetch(
        `${mcpBridgeUrl}/authorize/callback?grant=${encodeURIComponent(signedGrant)}`,
        { headers: { cookie: consentCookie }, redirect: "manual" },
      );
      expect(workerCb.status).toBe(302);
      const desktopCbUrl = workerCb.headers.get("location") ?? "";
      expect(desktopCbUrl).toContain(`${desktop.ready.httpUrl}/mcp/oauth/callback`);

      const desktopCb = await fetch(desktopCbUrl);
      expect(desktopCb.status).toBe(200);
      expect(await desktopCb.text()).toContain("Connected to ZeroCanvas");

      await waitForWs(
        messages,
        (m) => m.type === "mcp.status" && m.status.projectId === ids.projX && m.status.connected,
      );

      // 3. Claude Code session with HTTP bearer MCP injection edits Project X live in ProjectRoom.
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-claude",
          cwd: tempDir,
          projectId: ids.projX,
          mcpTransport: "http",
          selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
        }),
      );
      const claudeAck = await waitForWs(
        messages,
        (m) => m.type === "session.ack" && m.id === "start-claude",
      );
      const claudeSessionId = claudeAck.type === "session.ack" ? claudeAck.sessionId : "";

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-claude-x",
          sessionId: claudeSessionId,
          prompt: "Add hero heading",
        }),
      );
      const claudeDone = await waitForWs(
        messages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === claudeSessionId,
      );
      const claudeResult = JSON.parse(
        claudeDone.type === "provider.event" && claudeDone.event.type === "turn.completed"
          ? claudeDone.event.outputText
          : "{}",
      ) as { result?: { isError?: boolean } };
      expect(claudeResult.result?.isError).not.toBe(true);

      // 4. Codex session with local stdio MCP proxy injection also edits Project X live in ProjectRoom.
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-codex",
          cwd: tempDir,
          projectId: ids.projX,
          mcpTransport: "stdio",
          selection: { provider: "codex", model: "gpt-6-astra" },
        }),
      );
      const codexAck = await waitForWs(
        messages,
        (m) => m.type === "session.ack" && m.id === "start-codex",
      );
      const codexSessionId = codexAck.type === "session.ack" ? codexAck.sessionId : "";

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-codex-x",
          sessionId: codexSessionId,
          prompt: "Add stdio text",
        }),
      );
      const codexDone = await waitForWs(
        messages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === codexSessionId,
      );
      const codexResult = JSON.parse(
        codexDone.type === "provider.event" && codexDone.event.type === "turn.completed"
          ? codexDone.event.outputText
          : "{}",
      ) as { result?: { isError?: boolean } };
      expect(codexResult.result?.isError).not.toBe(true);

      // 5. Verify live ProjectRoom document contains both edits.
      const doc = await roomDoc(ids.projX);
      const names = Object.values(doc.nodes).map((n) => n.name);
      expect(names).toContain("Desktop MCP Hero");
      expect(names).toContain("Desktop Stdio Codex");

      // 6. Verify weekly MCP quota counter and `mcp.write` audit logs in D1.
      const repos = forWorkspace(db, ids.wsA);
      const week = usagePeriod(new Date());
      expect(await repos.usage.get(week, METRICS.mcpCalls)).toBe(2);
      const audits = await repos.audit.list();
      const mcpWrites = audits.filter((a) => a.action === "mcp.write" && a.targetId === ids.projX);
      expect(mcpWrites.length).toBeGreaterThanOrEqual(2);

      // 7. Out-of-scope Project Y is refused by workers/mcp.
      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-claude-y",
          sessionId: claudeSessionId,
          prompt: `OTHER:${ids.projY}`,
        }),
      );
      const yDone = await waitForWs(
        messages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === claudeSessionId &&
          m.event.outputText.includes("isn't shared with this connection"),
      );
      expect(yDone.type).toBe("provider.event");

      // 8. Exhausting Free's weekly MCP quota causes the next local agent call to be refused.
      const freeLimit = limitFor("free", "mcpCallsPerWeek");
      await repos.usage.incrementWithinLimit(week, METRICS.mcpCalls, freeLimit - 2, freeLimit);
      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-claude-quota",
          sessionId: claudeSessionId,
          prompt: "Hit quota",
        }),
      );
      const quotaDone = await waitForWs(
        messages,
        (m) =>
          m.type === "provider.event" &&
          m.event.type === "turn.completed" &&
          m.event.sessionId === claudeSessionId &&
          m.event.outputText.includes("MCP calls for the week"),
      );
      expect(quotaDone.type).toBe("provider.event");
    } finally {
      ws.close();
      await desktop.stop();
    }
  }, 60_000);
});

describe("P11-23 connecting inside the desktop app", () => {
  type Flow = { rid: string; cookie: string; clientId: string; redirectUri: string };

  async function register(redirectUri: string): Promise<string> {
    const res = await fetch(`${mcpBridgeUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    return ((await res.json()) as { client_id: string }).client_id;
  }

  async function authorize(clientId: string, redirectUri: string): Promise<Flow> {
    const url = new URL(`${mcpBridgeUrl}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      scope: "read write",
      state: "state",
    }).toString();
    const res = await fetch(url, { redirect: "manual" });
    // Whatever a client says about itself, the worker only ever sends it to the approval page.
    const consent = new URL(res.headers.get("location") ?? "");
    expect(consent.origin + consent.pathname).toBe(`${APP}/mcp/consent`);
    const request = await verifyMcpConsentRequest(
      consent.searchParams.get("request") ?? "",
      SECRET,
    );
    return {
      rid: request?.rid ?? "",
      cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
      clientId,
      redirectUri,
    };
  }

  async function approve(flow: Flow, projects: string[]) {
    const grant = await signMcpConsentGrant(
      {
        allow: true,
        rid: flow.rid,
        sub: "bob",
        ws: wsB,
        projects,
        scopes: ["read", "write"],
        desktop: true,
      },
      SECRET,
    );
    return fetch(`${mcpBridgeUrl}/authorize/callback?grant=${encodeURIComponent(grant)}`, {
      headers: { cookie: flow.cookie },
      redirect: "manual",
    });
  }

  async function token(flow: Flow, res: Response): Promise<string> {
    const back = new URL(res.headers.get("location") ?? "");
    const tokenRes = await fetch(`${mcpBridgeUrl}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: flow.clientId,
        code: back.searchParams.get("code") ?? "",
        redirect_uri: flow.redirectUri,
        code_verifier: VERIFIER,
      }),
    });
    return ((await tokenRes.json()) as { access_token: string }).access_token;
  }

  const works = async (accessToken: string) =>
    (
      await fetch(`${mcpBridgeUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
    ).status === 200;

  const VERIFIER = "v".repeat(64);
  const LOOPBACK = "http://127.0.0.1:41000/mcp/oauth/callback";
  let wsB = "";

  beforeAll(async () => {
    const d1 = env.DB as unknown as D1Binding;
    await insertTestUser(d1, { id: "bob", email: "bob@example.com", name: "Bob" });
    wsB = (await workspacesRepo(db).ensurePersonal({ userId: "bob", name: "Bob" })).id;
  });

  it("keeps the app's other projects connected and replaces only the same project's access", async () => {
    const clientId = await register(LOOPBACK);
    const connect = async (project: string, port: number) => {
      // The runtime gets a new port at each start.
      const flow = await authorize(clientId, LOOPBACK.replace("41000", String(port)));
      return token(flow, await approve(flow, [project]));
    };
    const first = await connect("p1", 41000);
    const other = await connect("p2", 41001);
    expect(await works(first)).toBe(true);
    const again = await connect("p1", 41002);
    expect([await works(first), await works(other), await works(again)]).toEqual([
      false,
      true,
      true,
    ]);

    // The plan's limit on connected clients still applies: Free has one, and the app is it.
    const second = await authorize(await register(LOOPBACK), LOOPBACK);
    expect((await approve(second, ["p1"])).status).toBe(403);
  });

  it("refuses an in-app approval for a client on another host or for several projects", async () => {
    const remote = "https://evil.example/callback";
    const flow = await authorize(await register(remote), remote);
    expect((await approve(flow, ["p1"])).status).toBe(400);
    const local = await authorize(await register(LOOPBACK), LOOPBACK);
    expect((await approve(local, ["p1", "p2"])).status).toBe(400);
  });
});
