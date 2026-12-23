/**
 * CLI entrypoint for the embedded ZeroCanvas Desktop loopback runtime (`apps/desktop-server`).
 *
 * Spawned by `apps/desktop` with `ZEROCANVAS_DESKTOP_TOKEN` and
 * `ZEROCANVAS_DESKTOP_ALLOWED_ORIGINS`. Prints a single JSON ready line on stdout once bound to
 * `127.0.0.1` and exits cleanly when signaled or when stdin closes (parent exit).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { type DesktopServerReady, redactLogs } from "@zerocanvas/protocol";
import { ZeroCanvasMcpManager } from "./mcp/oauth.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { createDesktopServer } from "./server.ts";

redactLogs();

const token = process.env.ZEROCANVAS_DESKTOP_TOKEN ?? "";
// Agent CLIs and connectors inherit this environment. The token opens every connected project, so it
// must not reach them, and Electron's node flag would break any Electron-based tool they start.
delete process.env.ZEROCANVAS_DESKTOP_TOKEN;
delete process.env.ELECTRON_RUN_AS_NODE;
const allowedOrigins = process.env.ZEROCANVAS_DESKTOP_ALLOWED_ORIGINS ?? "";
const rawPort = process.env.ZEROCANVAS_DESKTOP_PORT;
const port = rawPort ? Number(rawPort) : 0;

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("Invalid ZEROCANVAS_DESKTOP_PORT.");
  process.exit(1);
}

const cacheDir =
  process.env.ZEROCANVAS_DESKTOP_CACHE_DIR?.trim() || join(homedir(), ".zerocanvas", "desktop");
const registry = new ProviderRegistry({
  cacheFilePath: join(cacheDir, "model-discovery-cache.json"),
});
const mcpManager = new ZeroCanvasMcpManager({
  grantsFilePath: join(cacheDir, "mcp-grants.json"),
});

const handle = await createDesktopServer({
  token,
  allowedOrigins,
  port,
  registry,
  mcpManager,
  workspacesDir: join(cacheDir, "workspaces"),
  autoDetectOnStart: true,
});

const ready: DesktopServerReady = {
  type: "ready",
  host: handle.host,
  port: handle.port,
  httpUrl: handle.httpUrl,
  wsUrl: handle.wsUrl,
};
process.stdout.write(`${JSON.stringify(ready)}\n`);

const shutdown = () => {
  void handle.close().finally(() => process.exit(0));
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
// When spawned by Electron with piped stdin, parent crash closes stdin; exit so no orphan remains.
process.stdin.resume();
process.stdin.once("end", shutdown);
process.stdin.once("close", shutdown);
