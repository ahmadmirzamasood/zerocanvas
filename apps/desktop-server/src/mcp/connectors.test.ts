import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopServer } from "../server.ts";
import { McpConnectorManager, stripAmbientCredentials } from "./connectors.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("McpConnectorManager (isolated local stdio & remote HTTP/OAuth connectors)", () => {
  it("strips ambient ZeroCanvas and provider credentials while preserving explicit connector env", () => {
    const stripped = stripAmbientCredentials(
      {
        PATH: "/usr/bin",
        HOME: "/home/dev",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        OPENAI_API_KEY: "sk-openai-secret",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
        ZEROCANVAS_MCP_BEARER_TOKEN: "zc-mcp-secret",
        ZEROCANVAS_DESKTOP_TOKEN: "zc-desktop-secret",
        ROOM_TOKEN_SECRET: "room-secret",
        CUSTOM_API_KEY: "custom-ambient-secret",
      },
      {
        DESIGN_SYSTEM_TOKEN: "explicit-connector-token",
      },
    );

    expect(stripped.PATH).toBe("/usr/bin");
    expect(stripped.HOME).toBe("/home/dev");
    expect(stripped.DESIGN_SYSTEM_TOKEN).toBe("explicit-connector-token");
    expect(stripped.ANTHROPIC_API_KEY).toBeUndefined();
    expect(stripped.OPENAI_API_KEY).toBeUndefined();
    expect(stripped.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(stripped.ZEROCANVAS_MCP_BEARER_TOKEN).toBeUndefined();
    expect(stripped.ZEROCANVAS_DESKTOP_TOKEN).toBeUndefined();
    expect(stripped.ROOM_TOKEN_SECRET).toBeUndefined();
    expect(stripped.CUSTOM_API_KEY).toBeUndefined();
  });

  it("spawns stdio connectors with stripped env, enforces bounded startup, and cleans up owned process trees on disconnect", async () => {
    const dir = createTempDir("zc-stdio-conn-");
    const envReportPath = join(dir, "env.json");
    const childPidPath = join(dir, "grandchild.pid");
    const serverScript = join(dir, "mcp-server.mjs");
    const hangingScript = join(dir, "hanging-server.mjs");

    writeFileSync(
      serverScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync(${JSON.stringify(envReportPath)}, JSON.stringify({
  hasAnthropic: Boolean(process.env.ANTHROPIC_API_KEY),
  hasZeroCanvas: Boolean(process.env.ZEROCANVAS_MCP_BEARER_TOKEN),
  explicitVal: process.env.EXPLICIT_CONNECTOR_VAR ?? null,
}));

const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(childPidPath)}, String(grandchild.pid));

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_tokens" }] } }) + "\\n");
  }
});
`,
      "utf8",
    );

    writeFileSync(hangingScript, "setInterval(() => {}, 1000);\n", "utf8");

    const manager = new McpConnectorManager({
      baseEnv: {
        ...process.env,
        ANTHROPIC_API_KEY: "sk-ant-leak-test",
        ZEROCANVAS_MCP_BEARER_TOKEN: "zc-leak-test",
      },
    });

    try {
      // 1. Healthy stdio connector verifies env stripping and grandchild process-tree cleanup.
      const created = manager.upsertConnector({
        name: "design-tokens",
        transport: "stdio",
        command: process.execPath,
        args: [serverScript],
        env: { EXPLICIT_CONNECTOR_VAR: "ok-123" },
        enabled: true,
      });

      const connected = await manager.connect(created.id);
      expect(connected.status).toBe("connected");
      expect(connected.toolCount).toBe(1);
      expect(connected.pid).toBeGreaterThan(0);

      const envReport = JSON.parse(readFileSync(envReportPath, "utf8")) as {
        hasAnthropic: boolean;
        hasZeroCanvas: boolean;
        explicitVal: string | null;
      };
      expect(envReport.hasAnthropic).toBe(false);
      expect(envReport.hasZeroCanvas).toBe(false);
      expect(envReport.explicitVal).toBe("ok-123");

      const grandchildPid = Number(readFileSync(childPidPath, "utf8").trim());
      expect(grandchildPid).toBeGreaterThan(0);

      // Snapshot captures connected connectors; disconnecting stops both parent & grandchild.
      const snapshotBefore = manager.getActiveConnectorSnapshot();
      expect(snapshotBefore).toHaveLength(1);
      expect(snapshotBefore[0]?.name).toBe("design-tokens");

      await manager.disconnect(created.id);
      const connectorPid = connected.pid;
      expect(connectorPid).toBeDefined();
      if (connectorPid !== undefined) {
        expect(await waitForPidExit(connectorPid)).toBe(true);
      }
      expect(await waitForPidExit(grandchildPid)).toBe(true);

      // 2. Hanging stdio connector fails within bounded startupTimeoutMs and cleans up.
      const hanging = manager.upsertConnector({
        name: "hanging-mcp",
        transport: "stdio",
        command: process.execPath,
        args: [hangingScript],
        startupTimeoutMs: 250,
        enabled: true,
      });
      const failedStatus = await manager.connect(hanging.id);
      expect(failedStatus.status).toBe("error");
      expect(failedStatus.error).toContain("timed out");
    } finally {
      await manager.stopAll();
    }
  });

  it("completes loopback OAuth 2.1 for remote HTTP connectors and cleans up connectors on server.close()", async () => {
    const dir = createTempDir("zc-http-conn-");
    const tokenStorePath = join(dir, "connector-tokens.json");
    const seenHeaders: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth.figma.example/token") {
        return new Response(
          JSON.stringify({ access_token: "figma-oauth-access-123", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://mcp.figma.example/mcp") {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenHeaders.push(auth);
        const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "get_file" }, { name: "get_nodes" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const connectorManager = new McpConnectorManager({
      tokenStorePath,
      fetchImpl: mockFetch,
    });

    const token = "d".repeat(48);
    const server = await createDesktopServer({
      token,
      allowedOrigins: "https://app.zerocanvas.app",
      connectorManager,
    });

    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        Origin: "https://app.zerocanvas.app",
        "Content-Type": "application/json",
      };

      // Reject reserved "zerocanvas" connector name.
      const badRes = await fetch(`${server.httpUrl}/mcp/connectors`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "zerocanvas",
          transport: "http",
          url: "https://mcp.figma.example/mcp",
        }),
      });
      expect(badRes.status).toBe(400);

      // Register HTTP/OAuth connector.
      const createRes = await fetch(`${server.httpUrl}/mcp/connectors`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "figma",
          transport: "http",
          url: "https://mcp.figma.example/mcp",
          oauth: {
            authorizationUrl: "https://oauth.figma.example/authorize",
            tokenUrl: "https://oauth.figma.example/token",
            clientId: "zc-desktop-figma",
            scopes: ["file_read"],
          },
        }),
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { id: string; oauthConnected?: boolean };
      expect(created.oauthConnected).toBe(false);

      // Start loopback OAuth and complete callback.
      const startRes = await fetch(`${server.httpUrl}/mcp/connectors/${created.id}/oauth/start`, {
        method: "POST",
        headers,
      });
      expect(startRes.status).toBe(200);
      const { authUrl, state } = (await startRes.json()) as { authUrl: string; state: string };
      expect(authUrl).toContain("code_challenge_method=S256");

      const cbRes = await fetch(
        `${server.httpUrl}/mcp/connectors/oauth/callback?state=${encodeURIComponent(state)}&code=auth-code-1`,
      );
      expect(cbRes.status).toBe(200);

      // Connect and verify bearer token was used and persisted locally.
      const connectRes = await fetch(`${server.httpUrl}/mcp/connectors/${created.id}/connect`, {
        method: "POST",
        headers,
      });
      expect(connectRes.status).toBe(200);
      const connected = (await connectRes.json()) as {
        status: string;
        toolCount?: number;
        oauthConnected?: boolean;
      };
      expect(connected.status).toBe("connected");
      expect(connected.toolCount).toBe(2);
      expect(connected.oauthConnected).toBe(true);
      expect(seenHeaders).toContain("Bearer figma-oauth-access-123");

      const persisted = JSON.parse(readFileSync(tokenStorePath, "utf8")) as Record<
        string,
        { accessToken: string }
      >;
      expect(persisted[created.id]?.accessToken).toBe("figma-oauth-access-123");
    } finally {
      await server.close();
    }
  });
});
