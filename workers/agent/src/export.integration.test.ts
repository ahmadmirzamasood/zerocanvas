/**
 * Image export (P9-7) end to end in a local workerd: room token in, image out. The checks run
 * everywhere; the images need a browser Miniflare can launch (`ZEROCANVAS_BROWSER_TESTS=1`, CI).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { compile, initCompilerFromDisk } from "@zerocanvas/compiler-wasm/node";
import type { D1Binding } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import { googleCssUrl } from "@zerocanvas/integrations";
import type { ProjectDocument } from "@zerocanvas/model";
import { type RoomClaims, signRoomToken } from "@zerocanvas/protocol";
import { fontFamilies } from "@zerocanvas/renderer";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { screenshotHtml } from "./screenshot.ts";

const secrets = { ROOM_TOKEN_SECRET: "integration-test-room-secret-0123456789abcdef" };
const server = createTestHarness({
  root: join(import.meta.dirname, "..", ".."),
  workers: [
    { configPath: "agent/wrangler.jsonc", secrets },
    { configPath: "realtime/wrangler.jsonc", secrets },
  ],
});
const WS = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
const claims: Omit<RoomClaims, "v" | "iat" | "exp"> = {
  sub: "owner",
  ws: WS,
  pid: "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c",
  role: "owner",
  plan: "free",
  framework: "nextjs",
  templateId: "landing",
};
let doc: ProjectDocument;

beforeAll(async () => {
  initCompilerFromDisk();
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  const env = (await worker.getEnv()) as Env;
  // The hourly export cap counts per workspace (P10-4), so the workspace must exist.
  await insertTestUser(env.DB as unknown as D1Binding, { id: "owner", email: "owner@example.com" });
  await env.DB.prepare(
    "INSERT INTO workspaces (id, name, personal, owner_user_id, created_at) VALUES (?, 'Owner', 1, 'owner', ?)",
  )
    .bind(WS, Date.now())
    .run();
  // A room seeds itself only for a project that exists in D1 (P10-5).
  await env.DB.prepare(
    "INSERT INTO projects (id, workspace_id, name, framework, template_id, created_by, created_at, updated_at) VALUES (?, ?, 'Site', 'nextjs', 'landing', 'owner', ?, ?)",
  )
    .bind(claims.pid, WS, Date.now(), Date.now())
    .run();
  const room = env.PROJECT_ROOM.getByName(claims.pid) as unknown as {
    agentDocument(c: unknown): Promise<ProjectDocument>;
  };
  doc = await room.agentDocument(claims);
}, 120_000);
afterAll(() => server.close(), 120_000);

async function image(input: object, over: Partial<RoomClaims> = {}) {
  const { token } = await signRoomToken({ ...claims, ...over }, secrets.ROOM_TOKEN_SECRET);
  return server.fetch("/exports/image", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({
      pageId: doc.pages[0]?.id,
      breakpoint: "desktop",
      format: "png",
      scale: 1,
      ...input,
    }),
  });
}
const bytes = async (res: Response | Awaited<ReturnType<typeof image>>) => {
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
};

describe("image export checks", () => {
  it("needs a room token, a valid request and a page of this project", async () => {
    expect((await server.fetch("/exports/image", { method: "POST" })).status).toBe(401);
    expect((await image({ format: "gif" })).status).toBe(400);
    expect((await image({ pageId: "nope" })).status).toBe(404);
  });

  it("enforces the plan's largest scale", async () => {
    expect((await image({ scale: 3 })).status).toBe(403);
    expect((await image({ scale: 3, pageId: "nope" }, { plan: "pro" })).status).toBe(404);
  });
});

describe.runIf(process.env.ZEROCANVAS_BROWSER_TESTS === "1")("exported images", () => {
  it("match the preview at every breakpoint", async () => {
    const browser = await chromium.launch();
    for (const breakpoint of ["desktop", "tablet", "mobile"] as const) {
      const exported = PNG.sync.read(await bytes(await image({ breakpoint })));
      const width = doc.breakpoints[breakpoint]?.width ?? 0;
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      const pageId = doc.pages[0]?.id ?? "";
      const fonts = googleCssUrl(fontFamilies(doc));
      await page.setContent(
        screenshotHtml(doc, compile(doc), { pageId, breakpoint }, undefined, fonts),
        { waitUntil: "networkidle" },
      );
      const shown = PNG.sync.read(await page.screenshot({ fullPage: true }));
      expect([exported.width, exported.height]).toEqual([shown.width, shown.height]);
      const differ = pixelmatch(exported.data, shown.data, null, shown.width, shown.height, {
        threshold: 0.1,
      });
      console.info(breakpoint, `${((100 * differ) / (shown.width * shown.height)).toFixed(3)}%`);
      expect(differ / (shown.width * shown.height)).toBeLessThan(0.01);
      if (process.env.ZEROCANVAS_SCREENSHOTS)
        writeFileSync(
          join(process.env.ZEROCANVAS_SCREENSHOTS, `export-${breakpoint}.png`),
          PNG.sync.write(exported),
        );
    }
    await browser.close();
  }, 300_000);

  it("come in every format and scale, whole page or one layer", async () => {
    const one = PNG.sync.read(await bytes(await image({})));
    const two = PNG.sync.read(await bytes(await image({ scale: 2 })));
    expect([two.width, two.height]).toEqual([one.width * 2, one.height * 2]);
    const four = await image({ scale: 4, breakpoint: "mobile" }, { plan: "pro" });
    // Read every body: `server.close()` waits for unread ones, and hung CI for 2 minutes on this.
    const fourBytes = Buffer.from(await four.arrayBuffer());
    expect([200, 422]).toContain(four.status);
    if (four.status === 200)
      expect(PNG.sync.read(fourBytes).width).toBe((doc.breakpoints.mobile?.width ?? 0) * 4);
    expect((await bytes(await image({ format: "jpeg" }))).subarray(0, 3).toString("hex")).toBe(
      "ffd8ff",
    );
    const webp = await bytes(await image({ format: "webp", quality: 50 }));
    expect(webp.subarray(8, 12).toString()).toBe("WEBP");
    const root = doc.nodes[doc.pages[0]?.root ?? ""];
    const nodeId = root?.type === "frame" ? root.children[0] : undefined;
    const layer = PNG.sync.read(await bytes(await image({ nodeId })));
    expect(layer.height).toBeLessThan(one.height);
  }, 300_000);
});
