import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, insertTestUser, type TestDb } from "../testing.ts";
import { BUILD_STALE_MS, type Build, forWorkspace, workspacesRepo } from "./index.ts";

let t: TestDb;
let a: ReturnType<typeof forWorkspace>;
let b: ReturnType<typeof forWorkspace>;
let projectId: string;

beforeAll(async () => {
  t = await createTestDb();
  for (const u of ["ann", "bo"]) await insertTestUser(t.d1, { id: u, email: `${u}@example.com` });
  const ws = async (u: string) =>
    forWorkspace(t.db, (await workspacesRepo(t.db).ensurePersonal({ userId: u, name: u })).id);
  [a, b] = [await ws("ann"), await ws("bo")];
  projectId = (
    await a.projects.create({
      name: "Site",
      framework: "nextjs",
      templateId: "blank",
      createdBy: "ann",
    })
  ).id;
}, 60_000);
afterAll(() => t?.dispose());

const create = (max: number, now?: Date) =>
  a.builds.create({ projectId, revisionId: "r1", createdBy: "ann", now }, max);

describe("buildsRepo", () => {
  it("builds once however often the message arrives", async () => {
    const build = (await create(100)) as Build;
    expect(build.status).toBe("queued");
    const claims = await Promise.all([1, 2, 3].map(() => a.builds.claim(build.id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await a.builds.finish(build.id, { files: 3, bytes: 9 }))?.status).toBe("ready");
    // A late duplicate neither rebuilds nor overwrites the result.
    expect(await a.builds.claim(build.id)).toBeNull();
    expect(await a.builds.finish(build.id, { error: "UNAVAILABLE" })).toBeNull();
  });

  it("retries a released or abandoned build", async () => {
    const build = (await create(100)) as Build;
    const start = new Date();
    await a.builds.claim(build.id, start);
    await a.builds.release(build.id);
    expect(await a.builds.claim(build.id, start)).not.toBeNull();
    expect(await a.builds.claim(build.id, start)).toBeNull();
    const later = new Date(start.getTime() + BUILD_STALE_MS + 1);
    expect(await a.builds.claim(build.id, later)).not.toBeNull();
    await a.builds.finish(build.id, { error: "TIMEOUT" });
  });

  it("holds the limit under concurrent requests, and a dead build doesn't count", async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => create(2)));
    expect(results.filter((r) => "id" in r)).toHaveLength(2);
    for (const r of results) if ("id" in r) await a.builds.finish(r.id, { error: "TIMEOUT" });
    await create(1, new Date(Date.now() - BUILD_STALE_MS - 1000));
    expect(await create(1)).toHaveProperty("id");
  });

  it("is invisible to other workspaces (T1)", async () => {
    const build = (await create(100)) as Build;
    expect(await b.builds.get(build.id)).toBeNull();
    expect(await b.builds.claim(build.id)).toBeNull();
    expect(await b.builds.finish(build.id, { error: "TIMEOUT" })).toBeNull();
    await b.builds.release(build.id);
    expect((await a.builds.get(build.id))?.status).toBe("queued");
  });
});
