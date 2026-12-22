import type { WorkspaceRepos } from "@zerocanvas/db";
import { siteRecord } from "@zerocanvas/protocol";
import { describe, expect, it, vi } from "vitest";
import { goLive } from "./live.ts";
import { localBuild } from "./local-sandbox.ts";
import { readTar, textFile, writeTar } from "./tar.ts";

const repos = (status: string, expiresIn = 3_600_000, link = true) =>
  ({
    builds: { get: async () => ({ status }) },
    tempLinks: {
      activate: vi.fn(async () =>
        link
          ? {
              host: "site-abc",
              buildId: "b1",
              workspaceId: "ws1",
              passwordHash: "h",
              badge: true,
              expiresAt: new Date(Date.now() + expiresIn),
            }
          : null,
      ),
    },
  }) as unknown as WorkspaceRepos;

describe("goLive", () => {
  it("publishes a ready build until the link expires", async () => {
    const put = vi.fn(async () => {});
    await goLive(repos("ready"), { put }, "b1");
    const [key, value, options] = put.mock.calls[0] as unknown as [string, string, object];
    expect(key).toBe("site:site-abc");
    const record = siteRecord.parse(JSON.parse(value));
    expect(record).toMatchObject({ workspaceId: "ws1", buildId: "b1", passwordHash: "h" });
    expect(options).toEqual({ expiration: Math.floor(record.expiresAt / 1000) });
  });

  it("leaves the live site alone when a build failed, is obsolete or the link is ending", async () => {
    const put = vi.fn(async () => {});
    for (const r of [repos("failed"), repos("ready", 3_600_000, false), repos("ready", 1000)])
      await goLive(r, { put }, "b1");
    expect(put).not.toHaveBeenCalled();
  });
});

it("the local build has the project's pages and words", async () => {
  const result = await localBuild(
    writeTar([
      textFile("package.json", "{}"),
      textFile("app/page.tsx", "<main><h1>\n Hello \n</h1></main>"),
      textFile("app/about/page.tsx", "<p>About us</p>"),
    ]),
  );
  const site: Record<string, string> = {};
  if (result.ok)
    for await (const f of readTar(result.site)) site[f.path] = await new Response(f.body).text();
  expect(Object.keys(site).sort()).toEqual(["about.html", "index.html"]);
  expect(site["index.html"]).toContain("<p>Hello</p>");
});
