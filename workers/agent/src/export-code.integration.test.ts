/**
 * ZIP code export (P9-8) end to end in a local workerd: room token in, project out. The plan is
 * Pro by signed claims, because every workspace is on Free until billing (P10). Building the
 * unzipped project takes minutes, so it runs with `ZEROCANVAS_BUILD_TESTS=1` (CI).
 */
import { exec, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { compile, initCompilerFromDisk } from "@zerocanvas/compiler-wasm/node";
import type { D1Binding } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import type { ProjectDocument } from "@zerocanvas/model";
import { type RoomClaims, signRoomToken } from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const secrets = { ROOM_TOKEN_SECRET: "integration-test-room-secret-0123456789abcdef" };
const server = createTestHarness({
  root: join(import.meta.dirname, "..", ".."),
  workers: [
    { configPath: "agent/wrangler.jsonc", secrets },
    { configPath: "realtime/wrangler.jsonc", secrets },
  ],
});
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const KEY = `assets/${"ab".repeat(32)}.png`;
const WS = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
const claims = (framework: "nextjs" | "astro"): Omit<RoomClaims, "v" | "iat" | "exp"> => ({
  sub: "owner",
  ws: WS,
  pid: `0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a${framework === "astro" ? "2a" : "2b"}`,
  role: "owner",
  plan: "pro",
  framework,
  templateId: "landing",
});
type Room = {
  agentDocument(c: unknown): Promise<ProjectDocument>;
  agentTransaction(c: unknown, tx: string, ops: unknown[]): Promise<{ ok: boolean }>;
};
let env: Env;
const room = (c: { pid: string }) => env.PROJECT_ROOM.getByName(c.pid) as unknown as Room;
const work = mkdtempSync(join(tmpdir(), "zc-export-"));

async function exported(c: ReturnType<typeof claims>) {
  const { token } = await signRoomToken(c, secrets.ROOM_TOKEN_SECRET);
  return server.fetch("/exports/code", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

/** Unpacked by the system's own tool, so the file is checked by something we didn't write. */
async function unzipped(c: ReturnType<typeof claims>): Promise<string> {
  const res = await exported(c);
  expect(res.status).toBe(200);
  const dir = mkdtempSync(join(work, `${c.framework}-`));
  const file = join(work, `${c.framework}.zip`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  if (process.platform === "win32")
    execFileSync("C:/Windows/System32/tar.exe", ["-xf", file, "-C", dir]);
  else execFileSync("unzip", ["-q", file, "-d", dir]);
  return dir;
}

beforeAll(async () => {
  initCompilerFromDisk();
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as Env;
  // The hourly export cap counts per workspace (P10-4), so the workspace must exist.
  await insertTestUser(env.DB as unknown as D1Binding, { id: "owner", email: "owner@example.com" });
  await env.DB.prepare(
    "INSERT INTO workspaces (id, name, personal, owner_user_id, created_at) VALUES (?, 'Owner', 1, 'owner', ?)",
  )
    .bind(WS, Date.now())
    .run();
  // A room seeds itself only for a project that exists in D1 (P10-5).
  for (const c of [claims("nextjs"), claims("astro")])
    await env.DB.prepare(
      "INSERT INTO projects (id, workspace_id, name, framework, template_id, created_by, created_at, updated_at) VALUES (?, ?, 'Site', ?, 'landing', 'owner', ?, ?)",
    )
      .bind(c.pid, WS, c.framework, Date.now(), Date.now())
      .run();
  for (const c of [claims("nextjs"), claims("astro")]) {
    const doc = await room(c).agentDocument(c);
    const added = await room(c).agentTransaction(c, "add-image", [
      {
        op: "upsertAsset",
        asset: {
          id: "photo",
          name: "photo.png",
          mime: "image/png",
          width: 1,
          height: 1,
          bytes: PNG.length,
          key: KEY,
        },
      },
      {
        op: "insertNodes",
        parentId: doc.pages[0]?.root,
        index: 0,
        nodes: [
          {
            id: "photo-layer",
            type: "image",
            name: "Photo",
            tag: "img",
            style: { desktop: {} },
            assetId: "photo",
            alt: "A photo",
            decorative: false,
            fit: "fill",
          },
        ],
      },
    ]);
    expect(added).toEqual({ ok: true });
  }
}, 120_000);
afterAll(async () => {
  await server.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}, 120_000);

describe("ZIP code export", () => {
  it("needs a room token and the Pro plan", async () => {
    expect((await server.fetch("/exports/code", { method: "POST" })).status).toBe(401);
    const free = await exported({ ...claims("nextjs"), plan: "free" });
    expect([free.status, await free.json()]).toEqual([403, { code: "PLAN_REQUIRED" }]);
  });

  it("refuses a project whose image is missing, or in another workspace", async () => {
    await env.FILES.put(`ws/another-workspace/${KEY}`, PNG);
    expect((await exported(claims("nextjs"))).status).toBe(422);
  });

  it.each(["nextjs", "astro"] as const)(
    "holds the whole %s project",
    async (framework) => {
      const c = claims(framework);
      await env.FILES.put(`ws/${c.ws}/${KEY}`, PNG);
      const dir = await unzipped(c);
      const { files, assets } = compile(await room(c).agentDocument(c));
      for (const [path, text] of Object.entries(files))
        expect(readFileSync(join(dir, path), "utf8"), path).toBe(text);
      expect(assets).toHaveLength(1);
      expect(readFileSync(join(dir, assets[0]?.path ?? ""))).toEqual(PNG);
      if (process.env.ZEROCANVAS_BUILD_TESTS !== "1") return;
      // Not `execSync`: a blocked event loop drops the connection to workerd.
      await promisify(exec)("npm i --no-audit --no-fund && npm run build", { cwd: dir });
      expect(existsSync(join(dir, framework === "nextjs" ? "out" : "dist", "index.html"))).toBe(
        true,
      );
    },
    600_000,
  );
});
