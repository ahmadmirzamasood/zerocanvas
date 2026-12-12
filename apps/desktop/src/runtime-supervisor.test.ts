import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopHealthResponseSchema } from "@zerocanvas/protocol";
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type DesktopRuntimeHandle, launchDesktopRuntime } from "./runtime-supervisor.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverSourceEntry = resolve(here, "../../desktop-server/src/index.ts");
const builtServerEntry = resolve(here, "../../desktop-server/dist/index.mjs");

describe("apps/desktop runtime supervisor", () => {
  let runtime: DesktopRuntimeHandle | null = null;

  beforeAll(async () => {
    if (!existsSync(builtServerEntry)) {
      await build({
        entryPoints: [serverSourceEntry],
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        external: ["ws"],
        outfile: builtServerEntry,
      });
    }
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
  });
});
