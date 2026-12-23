import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_WS_PROTOCOL, desktopHealthResponseSchema } from "@zerocanvas/protocol";
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type DesktopRuntimeHandle, launchDesktopRuntime } from "./runtime-supervisor.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverSourceEntry = resolve(here, "../../desktop-server/src/index.ts");
const builtServerEntry = resolve(here, "../../desktop-server/dist/index.mjs");

describe("apps/desktop runtime supervisor", () => {
  let runtime: DesktopRuntimeHandle | null = null;

  beforeAll(async () => {
    // Always rebuilt: a leftover bundle would test old server code.
    await build({
      entryPoints: [serverSourceEntry],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["ws"],
      outfile: builtServerEntry,
    });
  });

  afterEach(async () => {
    if (runtime) {
      await runtime.stop();
      runtime = null;
    }
  });

  it("spawns the embedded loopback server with a per-launch token and tears it down cleanly", async () => {
    const appOrigin = "http://localhost:3000";
    runtime = await launchDesktopRuntime({
      serverEntryPath: builtServerEntry,
      appOrigin,
    });

    expect(runtime.info.httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(runtime.info.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/);
    expect(runtime.info.token.length).toBeGreaterThanOrEqual(43);

    // Authenticated request succeeds.
    const res = await fetch(`${runtime.info.httpUrl}/health`, {
      headers: { Authorization: `Bearer ${runtime.info.token}`, Origin: appOrigin },
    });
    expect(res.status).toBe(200);
    const health = desktopHealthResponseSchema.parse(await res.json());
    expect(health.pid).toBe(runtime.pid);

    // Missing token -> 401; foreign origin -> 403.
    expect((await fetch(`${runtime.info.httpUrl}/health`)).status).toBe(401);
    expect(
      (
        await fetch(`${runtime.info.httpUrl}/health`, {
          headers: {
            Authorization: `Bearer ${runtime.info.token}`,
            Origin: "https://evil.example",
          },
        })
      ).status,
    ).toBe(403);

    // Clean teardown closes the loopback listener.
    const url = runtime.info.httpUrl;
    await runtime.stop();
    runtime = null;
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  }, 20_000);

  it("keeps its token from agents and stops them when the app quits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-supervisor-"));
    const report = join(dir, "agent.json");
    const script = join(dir, "claude.mjs");
    writeFileSync(
      script,
      `import { renameSync, writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(`${report}.tmp`)}, JSON.stringify({ pid: process.pid, env: Object.keys(process.env) }));
      renameSync(${JSON.stringify(`${report}.tmp`)}, ${JSON.stringify(report)});
      setTimeout(() => {}, 30_000);`,
    );
    const windows = process.platform === "win32";
    const binaryPath = join(dir, windows ? "claude.cmd" : "claude");
    writeFileSync(
      binaryPath,
      windows
        ? `@"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    );
    chmodSync(binaryPath, 0o755);

    runtime = await launchDesktopRuntime({
      serverEntryPath: builtServerEntry,
      appOrigin: "http://localhost:3000",
    });
    const ws = new WebSocket(runtime.info.wsUrl, [DESKTOP_WS_PROTOCOL, runtime.info.token]);
    ws.addEventListener("open", () => {
      const selection = { provider: "claudeAgent", model: "claude-sonnet-5" };
      ws.send(JSON.stringify({ type: "session.start", id: "s", cwd: dir, binaryPath, selection }));
    });
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.type === "session.ack" && msg.id === "s") {
        const { sessionId } = msg;
        ws.send(JSON.stringify({ type: "session.send_turn", id: "t", sessionId, prompt: "hi" }));
      }
    });
    await expect.poll(() => existsSync(report), { timeout: 10_000 }).toBe(true);
    const agent = JSON.parse(readFileSync(report, "utf8")) as { pid: number; env: string[] };
    expect(agent.env).not.toContain("ZEROCANVAS_DESKTOP_TOKEN");
    expect(agent.env).not.toContain("ELECTRON_RUN_AS_NODE");

    await runtime.stop();
    runtime = null;
    expect(() => process.kill(agent.pid, 0)).toThrow();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 25_000);
});
