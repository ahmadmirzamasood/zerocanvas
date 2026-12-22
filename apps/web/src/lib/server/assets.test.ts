import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => ({
  ApiFailure: class ApiFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
  notFound: () => new Error("not found"),
}));

const { copyAssets, countUpload, deleteAsset, issueUpload, storeFile, UPLOADS_PER_HOUR } =
  await import("./assets.ts");

let t: TestDb;
let repos: ReturnType<typeof forWorkspace>;
let ws: Awaited<ReturnType<ReturnType<typeof workspacesRepo>["ensurePersonal"]>>;

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "u1", email: "u1@example.com" });
  ws = await workspacesRepo(t.db).ensurePersonal({ userId: "u1", name: "U1" });
  repos = forWorkspace(t.db, ws.id);
}, 60_000);

afterAll(async () => {
  await t?.dispose();
});

describe("image dimensions (SECURITY: uploads)", () => {
  const png = (width: number, height: number) => {
    const b = new Uint8Array(24);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(b.buffer).setUint32(16, width);
    new DataView(b.buffer).setUint32(20, height);
    return b;
  };
  const store = async (width: number, height: number) => {
    // A workspace of its own, so these files don't count against the other tests' storage.
    await insertTestUser(t.d1, { id: `dim-${width}`, email: `dim-${width}@example.com` });
    const ws = await workspacesRepo(t.db).ensurePersonal({ userId: `dim-${width}`, name: "D" });
    const repos = forWorkspace(t.db, ws.id);
    const project = await repos.projects.create({
      name: "P",
      framework: "nextjs",
      templateId: "blank",
      createdBy: `dim-${width}`,
    });
    const server = {
      db: t.db,
      env: { FILES: { head: async () => null, put: async () => {}, delete: async () => {} } },
    } as unknown as Parameters<typeof storeFile>[0];
    const c = { ws: ws.id, sub: `dim-${width}` };
    let n = 0;
    const id = () => `dim-${width}x${height}-${n++}`;
    return storeFile(server, repos, project.id, c, "a.png", png(width, height), id);
  };

  it("refuses a small file that unpacks into more than 100 megapixels", async () => {
    await expect(store(20_000, 20_000)).rejects.toMatchObject({
      code: "UPLOAD_REJECTED",
      status: 415,
    });
    await expect(store(10_000, 10_000)).resolves.toMatchObject({
      asset: { width: 10_000 },
    });
  });
});

describe("upload rate limit (SECURITY: rate limits on uploads)", () => {
  it("allows a few hundred files an hour per workspace, atomically, then resets", async () => {
    expect(UPLOADS_PER_HOUR).toBe(200);
    const now = new Date("2026-12-05T10:15:00Z");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => countUpload(repos, now, 5)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "RATE_LIMITED", status: 429 });
    await expect(countUpload(repos, new Date("2026-12-05T11:00:00Z"), 5)).resolves.toBeUndefined();
  });
});

describe("a file dropped on the canvas (P4B-3) is checked against the plan before it uploads", () => {
  const MB = 1024 * 1024;
  const server = { authEnv: { BETTER_AUTH_SECRET: "s".repeat(32) } } as unknown as Parameters<
    typeof issueUpload
  >[0];
  const ctx = () =>
    ({ user: { id: "u1" }, workspace: ws, role: "owner", repos }) as unknown as Parameters<
      typeof issueUpload
    >[1];

  it("refuses a file over the plan's size and then a full storage, with the plan error", async () => {
    const project = await repos.projects.create({
      name: "Drops",
      framework: "nextjs",
      templateId: "blank",
      createdBy: "u1",
    });
    const ticket = await issueUpload(server, ctx(), project.id, { name: "photo.png", bytes: MB });
    expect(ticket.maxBytes).toBe(5 * MB);

    await expect(
      issueUpload(server, ctx(), project.id, { name: "huge.png", bytes: 6 * MB }),
    ).rejects.toMatchObject({ code: "LIMIT_REACHED", status: 403 });

    // Fill the Free plan's 250 MB, then a small drop is refused too.
    await repos.assets.createWithinLimits(
      {
        id: "a-full",
        projectId: project.id,
        r2Key: "assets/full.png",
        name: "full.png",
        mime: "image/png",
        bytes: 250 * MB,
        width: 1,
        height: 1,
        sha256: "f".repeat(64),
        createdBy: "u1",
      },
      { maxFiles: 100, maxBytes: 250 * MB },
    );
    const full = issueUpload(server, ctx(), project.id, { name: "dot.png", bytes: 100 });
    await expect(full).rejects.toMatchObject({ code: "LIMIT_REACHED", status: 403 });
    await expect(full).rejects.toThrow(/storage is full/);
  });
});

describe("copying images between projects on paste (P4B-12)", () => {
  const MB = 1024 * 1024;
  const deleted: string[] = [];
  const server = {
    authEnv: { BETTER_AUTH_SECRET: "s".repeat(32) },
    env: { FILES: { delete: async (key: string) => void deleted.push(key) } },
  } as unknown as Parameters<typeof deleteAsset>[0];
  const ctx = () =>
    ({ user: { id: "u1" }, workspace: ws, role: "owner", repos }) as unknown as Parameters<
      typeof copyAssets
    >[0];
  let n = 0;
  const newId = () => `copied-${++n}`;
  const key = (c: string) => `assets/${c.repeat(64)}.png`;
  const project = (name: string) =>
    repos.projects.create({ name, framework: "nextjs", templateId: "blank", createdBy: "u1" });
  const stored = (id: string, projectId: string, r2Key: string, bytes = 1000) =>
    repos.assets.createWithinLimits(
      {
        id,
        projectId,
        r2Key,
        name: `${id}.png`,
        mime: "image/png",
        bytes,
        width: 10,
        height: 20,
        sha256: r2Key.slice(7, 71),
        createdBy: "u1",
      },
      { maxFiles: Number.POSITIVE_INFINITY, maxBytes: Number.POSITIVE_INFINITY },
    );

  it("adds a row for the same stored file to the target, without counting the file twice", async () => {
    const a = await project("Copy A");
    const b = await project("Copy B");
    await stored("src-1", a.id, key("1"));
    const before = await repos.assets.usage();

    const r = await copyAssets(ctx(), b.id, { sourceProjectId: a.id, assetIds: ["src-1"] }, newId);
    expect(r.refused).toEqual([]);
    const copy = r.assets["src-1"];
    expect(copy).toMatchObject({ name: "src-1.png", key: key("1"), width: 10, height: 20 });
    expect(copy?.id).not.toBe("src-1");
    expect(await repos.assets.findByKey(b.id, key("1"))).toMatchObject({ id: copy?.id });
    expect(await repos.assets.usage()).toEqual(before);

    // Pasting again reuses the row the target already has.
    const again = await copyAssets(
      ctx(),
      b.id,
      { sourceProjectId: a.id, assetIds: ["src-1"] },
      newId,
    );
    expect(again.assets["src-1"]?.id).toBe(copy?.id);
    expect(await repos.assets.listForProject(b.id)).toHaveLength(1);
  });

  it("refuses a project or an asset of another workspace", async () => {
    await insertTestUser(t.d1, { id: "u2", email: "u2@example.com" });
    const ws2 = await workspacesRepo(t.db).ensurePersonal({ userId: "u2", name: "U2" });
    const repos2 = forWorkspace(t.db, ws2.id);
    const theirs = await repos2.projects.create({
      name: "Theirs",
      framework: "nextjs",
      templateId: "blank",
      createdBy: "u2",
    });
    await repos2.assets.createWithinLimits(
      {
        id: "their-asset",
        projectId: theirs.id,
        r2Key: key("2"),
        name: "secret.png",
        mime: "image/png",
        bytes: 1000,
        width: 1,
        height: 1,
        sha256: "2".repeat(64),
        createdBy: "u2",
      },
      { maxFiles: 100, maxBytes: 250 * MB },
    );
    const mine = await project("Mine");

    // Their project as the source: not found, as if it didn't exist.
    await expect(
      copyAssets(ctx(), mine.id, { sourceProjectId: theirs.id, assetIds: ["their-asset"] }, newId),
    ).rejects.toThrow(/not found/);
    // Their asset id named under one of my projects: refused, nothing added.
    const other = await project("Mine too");
    const r = await copyAssets(
      ctx(),
      mine.id,
      { sourceProjectId: other.id, assetIds: ["their-asset"] },
      newId,
    );
    expect(r.assets).toEqual({});
    expect(r.refused).toEqual([{ id: "their-asset", message: expect.any(String) }]);
    // Their project as the target: not found.
    await expect(
      copyAssets(ctx(), theirs.id, { sourceProjectId: other.id, assetIds: ["x"] }, newId),
    ).rejects.toThrow(/not found/);
    expect(await repos2.assets.listForProject(theirs.id)).toHaveLength(1);
    expect(await repos.assets.findByKey(mine.id, key("2"))).toBeNull();
  });

  it("keeps to the plan: a file over the per-file size is refused, the rest come along", async () => {
    const a = await project("Big A");
    const b = await project("Big B");
    // Stored while on a bigger plan; the workspace is on Free (5 MB files) now.
    await stored("big", a.id, key("3"), 8 * MB);
    await stored("small", a.id, key("4"), 2000);
    const r = await copyAssets(
      ctx(),
      b.id,
      { sourceProjectId: a.id, assetIds: ["big", "small"] },
      newId,
    );
    expect(Object.keys(r.assets)).toEqual(["small"]);
    expect(r.refused).toEqual([{ id: "big", message: expect.stringMatching(/up to 5 MB/) }]);
    expect(await repos.assets.findByKey(b.id, key("3"))).toBeNull();
  });

  it("refuses a copy whose file is gone when storage is full", async () => {
    const a = await project("Full A");
    const b = await project("Full B");
    // The source row exists while the copy is checked but its file was deleted meanwhile:
    // the copy then has to fit the plan like a new upload, and the storage is full.
    const fill = await stored("filler", a.id, key("5"), 250 * MB);
    expect("limitReached" in fill).toBe(false);
    await stored("gone", a.id, key("6"), 1000);
    const get = repos.assets.get;
    repos.assets.get = async (projectId, assetId) => {
      const row = await get(projectId, assetId);
      if (assetId === "gone") await repos.assets.delete(a.id, "gone");
      return row;
    };
    try {
      const r = await copyAssets(ctx(), b.id, { sourceProjectId: a.id, assetIds: ["gone"] }, newId);
      expect(r.assets).toEqual({});
      expect(r.refused).toEqual([
        { id: "gone", message: expect.stringMatching(/storage is full/) },
      ]);
    } finally {
      repos.assets.get = get;
      await repos.assets.delete(a.id, "filler");
    }
  });

  it("keeps the stored file until the last project using it deletes its asset", async () => {
    const a = await project("Shared A");
    const b = await project("Shared B");
    await stored("shared", a.id, key("7"));
    const r = await copyAssets(ctx(), b.id, { sourceProjectId: a.id, assetIds: ["shared"] }, newId);
    const copy = r.assets.shared;
    if (!copy) throw new Error("not copied");

    deleted.length = 0;
    await deleteAsset(server, ctx(), a.id, "shared");
    expect(deleted).toEqual([]);
    // Project B still has its row, which is what authorizes serving the file to it.
    expect(await repos.assets.findByKey(b.id, key("7"))).not.toBeNull();

    await deleteAsset(server, ctx(), b.id, copy.id);
    expect(deleted).toEqual([`ws/${ws.id}/${key("7")}`]);
  });
});
