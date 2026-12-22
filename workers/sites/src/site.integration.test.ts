/** T6 (SECURITY): temporary links say `noindex`, passwords hold, and a takedown answers 451. */
import { join } from "node:path";
import {
  hashSitePassword,
  newSiteHost,
  SITE_HOST,
  type SiteRecord,
  siteKey,
  takedownKey,
} from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { REVIEW_PATH } from "./review.ts";

const server = createTestHarness({
  root: join(import.meta.dirname, ".."),
  workers: [{ configPath: "wrangler.jsonc" }],
});
let env: Env;
beforeAll(async () => {
  await server.listen();
  env = (await server.getWorker().getEnv()) as Env;
  const put = (path: string, body: string, ws = "ws1") =>
    env.FILES.put(`ws/${ws}/builds/b1/site/${path}`, body);
  await put("index.html", "<html><body><h1>Home</h1></body></html>");
  await put("about.html", "<html><body>Next page</body></html>");
  await put("team/index.html", "<html><body>Astro page</body></html>");
  await put("404.html", "<html><body>Custom 404</body></html>");
  await put("_next/a.js", "let a");
  await env.FILES.put("ws/ws1/builds/b1/build.log", "private log");
}, 120_000);
afterAll(() => server.close(), 60_000);

async function link(over: Partial<SiteRecord> = {}): Promise<string> {
  const host = newSiteHost("Été & Co.");
  const record: SiteRecord = {
    workspaceId: "ws1",
    buildId: "b1",
    passwordHash: null,
    reviewKey: null,
    badge: false,
    expiresAt: Date.now() + 3_600_000,
    ...over,
  };
  await env.CONFIG.put(siteKey(host), JSON.stringify(record));
  return host;
}
const open = (host: string, path = "/", init: RequestInit = {}) =>
  server.fetch(`http://${host}.localhost${path}`, { redirect: "manual", ...init } as never);
const form = (password: string) => ({
  method: "POST",
  body: new URLSearchParams({ password }).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded" },
});

describe("temporary links (T6)", () => {
  it("serve pages from both frameworks, and only the site's own files", async () => {
    const host = await link();
    expect(host).toMatch(SITE_HOST);
    expect(host).toMatch(/^ete-co-/);
    const got = async (path: string) => {
      const res = await open(host, path);
      return [res.status, (await res.text()).replace(/<[^>]+>/g, "")];
    };
    expect(await got("/")).toEqual([200, "Home"]);
    expect(await got("/about")).toEqual([200, "Next page"]);
    expect(await got("/team/")).toEqual([200, "Astro page"]);
    expect(await got("/nope")).toEqual([404, "Custom 404"]);
    expect(await got("/..%2fbuild.log")).toEqual([404, "Custom 404"]);
    expect((await open(host, "/_next/a.js")).headers.get("content-type")).toContain("javascript");
  });

  it("answer noindex on everything, whatever the status", async () => {
    const host = await link();
    const locked = await link({ passwordHash: await hashSitePassword("x") });
    const down = await link();
    await env.CONFIG.put(takedownKey(down), "phishing");
    const answers = await Promise.all([
      open(host),
      open(host, "/nope"),
      open(host, "/_next/a.js"),
      open(host, "/", { method: "DELETE" }),
      open(locked),
      open(down),
      open(newSiteHost("missing")),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 404, 200, 405, 401, 451, 404]);
    for (const r of answers) expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("keep everything behind the password", async () => {
    const host = await link({ passwordHash: await hashSitePassword("open sesame") });
    expect(await (await open(host, "/about")).text()).not.toContain("Next page");
    expect((await open(host, "/about", form("wrong"))).status).toBe(401);
    const right = await open(host, "/about", form("open sesame"));
    expect([right.status, right.headers.get("location")]).toEqual([303, "/about"]);
    const cookie = right.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    const headers = { cookie: cookie.split(";")[0] ?? "" };
    expect(await (await open(host, "/about", { headers })).text()).toContain("Next page");
    // It opens neither another link nor this one after a new password.
    const other = await link({ passwordHash: await hashSitePassword("open sesame") });
    expect((await open(other, "/", { headers })).status).toBe(401);
  });

  it("slow down password guessing", async () => {
    const host = await link({ passwordHash: await hashSitePassword("x") });
    // The limit is 10 a minute, and the minute can turn over once while this runs.
    const codes: number[] = [];
    while (codes.length < 21 && !codes.includes(429))
      codes.push((await open(host, "/", form("no"))).status);
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(codes.at(-1)).toBe(429);
  }, 30_000);

  it("answer 451 after a takedown, with or without the password, and 404 once expired", async () => {
    const host = await link({ passwordHash: await hashSitePassword("x") });
    await env.CONFIG.put(takedownKey(host), "");
    expect((await open(host, "/", form("x"))).status).toBe(451);
    expect((await open(await link({ expiresAt: Date.now() - 1 }))).status).toBe(404);
  });

  it("have a feedback box only when the owner allows it", async () => {
    const host = await link({ reviewKey: "k1" });
    expect(await (await open(host)).text()).toContain('data-key="k1"');
    // A browser must not keep the page from before the box was turned on.
    expect((await open(host)).headers.get("etag")).toBeNull();
    expect((await open(host, REVIEW_PATH)).status).toBe(200);
    const closed = await link();
    expect(await (await open(closed)).text()).not.toContain("data-key");
    expect((await open(closed, REVIEW_PATH)).status).toBe(404);
  });

  it("carry the badge and the report link on Free only", async () => {
    expect(await (await open(await link({ badge: true }))).text()).toContain(
      "Made with ZeroCanvas",
    );
    expect(await (await open(await link())).text()).not.toContain("ZeroCanvas");
  });
});
