/**
 * P10-8 done-when: soft-deleted projects past their 30-day restore window are purged (D1 rows,
 * ProjectRoom, AgentSessions, temporary link record, the project's own R2 files); younger ones
 * stay restorable; nothing else is touched; reruns are safe; a failure is finished by the next
 * run; and a restore racing the purge either wins whole or loses whole.
 */
import {
  forWorkspace,
  type Project,
  projectPurgeRepo,
  RESTORE_WINDOW_MS,
  workspacesRepo,
} from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { siteKey } from "@zerocanvas/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ProjectPurgeDeps, purgeDeletedProjects } from "./project-purge.ts";
import type { PurgeBucket } from "./purge.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-06T03:17:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

let t: TestDb;
beforeEach(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "ann", email: "ann@example.com" });
  await insertTestUser(t.d1, { id: "bo", email: "bo@example.com" });
}, 60_000);
afterEach(async () => {
  await t?.dispose();
});

/** Stand-ins for R2, KV and the two Durable Object namespaces, recording what was purged. */
function world() {
  const files = new Set<string>();
  const kv = new Set<string>();
  const rooms: string[] = [];
  const sessions: string[] = [];
  const faults = {
    room: null as ((projectId: string) => void | Promise<void>) | null,
    deleteCalls: 0,
    failDeleteOnCall: 0,
  };
  const bucket: PurgeBucket = {
    list: (async (opts?: R2ListOptions) => {
      const objects = [...files]
        .filter((k) => k.startsWith(opts?.prefix ?? ""))
        .sort()
        .slice(0, opts?.limit ?? 1000)
        .map((key) => ({ key }));
      return { objects, truncated: false, delimitedPrefixes: [] };
    }) as unknown as PurgeBucket["list"],
    delete: (async (k: string | string[]) => {
      faults.deleteCalls++;
      if (faults.deleteCalls === faults.failDeleteOnCall) throw new Error("R2 unavailable");
      for (const key of Array.isArray(k) ? k : [k]) files.delete(key);
    }) as PurgeBucket["delete"],
  };
  const deps = (): ProjectPurgeDeps => ({
    db: t.db,
    files: bucket,
    kv: { delete: async (key) => void kv.delete(key) },
    rooms: {
      async purge(projectId) {
        await faults.room?.(projectId);
        rooms.push(projectId);
      },
    },
    sessions: { purge: async (name) => void sessions.push(name) },
    log: () => {},
  });
  return { files, kv, rooms, sessions, faults, deps };
}

type World = ReturnType<typeof world>;

/** A project with every kind of row and file that belongs to it. */
async function seedProject(
  w: World,
  user: string,
  name: string,
  deletedAgo: number | null,
): Promise<{ wsId: string; project: Project; own: string[]; shared: string }> {
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: user, name: user });
  const repos = forWorkspace(t.db, ws.id);
  const project = await repos.projects.create({
    name,
    framework: "nextjs",
    templateId: "blank",
    createdBy: user,
    now: ago(60 * DAY),
  });
  const p = project.id;
  const at = ago(40 * DAY).getTime();
  const snapshot = `projects/${p}/snapshots/${at}.loro`;
  await repos.revisions.record({
    projectId: p,
    frontiers: [],
    snapshotKey: snapshot,
    authorKind: "user",
    authorIds: [user],
    changeCount: 1,
    summary: null,
    now: ago(40 * DAY),
  });
  // Content-addressed and shared by every project of the workspace that uses the same image.
  const shared = "assets/0f1e2d3c.png";
  const run = (q: string, ...args: unknown[]) =>
    t.d1
      .prepare(q)
      .bind(...args)
      .run();
  await run(
    "insert into assets (id, workspace_id, project_id, r2_key, name, mime, bytes, width, height, sha256, created_by, created_at) values (?, ?, ?, ?, 'a.png', 'image/png', 10, 1, 1, '0f1e2d3c', ?, ?)",
    `${p}-asset`,
    ws.id,
    p,
    shared,
    user,
    at,
  );
  await run(
    "insert into comment_threads (id, workspace_id, project_id, page_id, node_id, breakpoint, x, y, created_by, created_at, updated_at) values (?, ?, ?, 'page', null, 'desktop', 0.5, 0.5, ?, ?, ?)",
    `${p}-thread`,
    ws.id,
    p,
    user,
    at,
    at,
  );
  await run(
    "insert into comments (id, workspace_id, thread_id, author_id, author_name, body, mentions, created_at) values (?, ?, ?, ?, 'Ann', 'Looks good', '[]', ?)",
    `${p}-comment`,
    ws.id,
    `${p}-thread`,
    user,
    at,
  );
  await run(
    "insert into builds (id, workspace_id, project_id, revision_id, status, created_at) values (?, ?, ?, 'rev', 'ready', ?)",
    `${p}-build`,
    ws.id,
    p,
    at,
  );
  const host = `${name.toLowerCase()}-${p.slice(-6)}`;
  await run(
    "insert into temp_links (project_id, workspace_id, host, build_id, badge, expires_at, updated_at) values (?, ?, ?, ?, 1, ?, ?)",
    p,
    ws.id,
    host,
    `${p}-build`,
    at + 7 * DAY,
    at,
  );
  await run(
    "insert into publishes (project_id, provider, workspace_id, target, run_id, revision_id, status, updated_at) values (?, 'github', ?, '{}', ?, 'rev', 'done', ?)",
    p,
    ws.id,
    `${p}-run`,
    at,
  );
  const own = [
    `ws/${ws.id}/${snapshot}`,
    `ws/${ws.id}/builds/${p}-build/site/index.html`,
    `ws/${ws.id}/builds/${p}-build/pages.json`,
  ];
  for (const key of [...own, `ws/${ws.id}/${shared}`]) w.files.add(key);
  w.kv.add(siteKey(host));
  if (deletedAgo !== null) await repos.projects.softDelete(p, ago(deletedAgo));
  return { wsId: ws.id, project, own, shared: `ws/${ws.id}/${shared}` };
}

/** Rows left for a project in every table that holds project data. */
async function rowsFor(projectId: string): Promise<Record<string, number>> {
  const count = async (q: string, id = projectId) =>
    (await t.d1.prepare(q).bind(id).first<{ n: number }>())?.n ?? 0;
  return {
    projects: await count("select count(*) n from projects where id = ?"),
    revisions: await count("select count(*) n from revisions where project_id = ?"),
    assets: await count("select count(*) n from assets where project_id = ?"),
    threads: await count("select count(*) n from comment_threads where project_id = ?"),
    comments: await count("select count(*) n from comments where id = ?", `${projectId}-comment`),
    builds: await count("select count(*) n from builds where project_id = ?"),
    tempLinks: await count("select count(*) n from temp_links where project_id = ?"),
    publishes: await count("select count(*) n from publishes where project_id = ?"),
  };
}

const NONE = {
  projects: 0,
  revisions: 0,
  assets: 0,
  threads: 0,
  comments: 0,
  builds: 0,
  tempLinks: 0,
  publishes: 0,
};
const ALL = {
  projects: 1,
  revisions: 1,
  assets: 1,
  threads: 1,
  comments: 1,
  builds: 1,
  tempLinks: 1,
  publishes: 1,
};

// Each test seeds a real local D1; under the full suite a run takes several seconds.
describe("purgeDeletedProjects (P10-8)", { timeout: 30_000 }, () => {
  it("purges a project deleted more than 30 days ago, and only what is its own", async () => {
    const w = world();
    const expired = await seedProject(w, "ann", "Old", 31 * DAY);
    const live = await seedProject(w, "ann", "Live", null);
    const theirs = await seedProject(w, "bo", "Bo", null);
    const before = new Set(w.files);

    const result = await purgeDeletedProjects(w.deps(), NOW);

    expect(result).toEqual({ purged: 1, skipped: 0, failed: [] });
    expect(await rowsFor(expired.project.id)).toEqual(NONE);
    expect(w.rooms).toEqual([expired.project.id]);
    expect(w.sessions).toEqual([`${expired.project.id}:ann`]);
    for (const key of expired.own) expect(w.files.has(key)).toBe(false);
    // The image is shared with the live project (same content, same key): it stays.
    expect(w.files.has(expired.shared)).toBe(true);
    expect([...w.kv].some((k) => k.startsWith("site:old-"))).toBe(false);
    // Everything else, in this workspace and the other one, is untouched.
    expect([...before].filter((k) => !w.files.has(k)).sort()).toEqual([...expired.own].sort());
    for (const other of [live, theirs]) {
      expect(await rowsFor(other.project.id)).toEqual(ALL);
      for (const key of other.own) expect(w.files.has(key)).toBe(true);
    }
    expect(w.kv.size).toBe(2);
  });

  it("keeps a project deleted 29 days ago, still restorable", async () => {
    const w = world();
    const recent = await seedProject(w, "ann", "Recent", 29 * DAY);
    const before = new Set(w.files);

    expect(await purgeDeletedProjects(w.deps(), NOW)).toEqual({
      purged: 0,
      skipped: 0,
      failed: [],
    });
    expect(await rowsFor(recent.project.id)).toEqual(ALL);
    expect(w.rooms).toEqual([]);
    expect(w.files).toEqual(before);
    const repos = forWorkspace(t.db, recent.wsId);
    expect((await repos.projects.listTrash(NOW)).map((p) => p.id)).toEqual([recent.project.id]);
    const restored = await repos.projects.restore(recent.project.id, NOW);
    expect(restored && "id" in restored ? restored.id : null).toBe(recent.project.id);
  });

  it("works through every page and is a no-op when run again", async () => {
    const w = world();
    const expired: string[] = [];
    for (let i = 0; i < 7; i++)
      expired.push(
        (await seedProject(w, i % 2 ? "bo" : "ann", `P${i}`, (31 + i) * DAY)).project.id,
      );
    const keep = await seedProject(w, "ann", "Keep", 10 * DAY);

    expect(await purgeDeletedProjects(w.deps(), NOW, { pageSize: 3 })).toEqual({
      purged: 7,
      skipped: 0,
      failed: [],
    });
    for (const id of expired) expect(await rowsFor(id)).toEqual(NONE);
    expect([...w.rooms].sort()).toEqual([...expired].sort());
    const filesAfter = new Set(w.files);

    expect(await purgeDeletedProjects(w.deps(), NOW, { pageSize: 3 })).toEqual({
      purged: 0,
      skipped: 0,
      failed: [],
    });
    expect(w.files).toEqual(filesAfter);
    expect(w.rooms).toHaveLength(7);
    expect(await rowsFor(keep.project.id)).toEqual(ALL);
  });

  it("stops a run at maxProjects and leaves the rest for the next run", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await seedProject(w, "ann", `P${i}`, 40 * DAY);
    expect(await purgeDeletedProjects(w.deps(), NOW, { pageSize: 2, maxProjects: 3 })).toEqual({
      purged: 3,
      skipped: 0,
      failed: [],
    });
    expect(await purgeDeletedProjects(w.deps(), NOW, { pageSize: 2, maxProjects: 3 })).toEqual({
      purged: 2,
      skipped: 0,
      failed: [],
    });
  });

  it("leaves a project that failed part-way claimed, unrestorable, and finishes it next run", async () => {
    const w = world();
    const broken = await seedProject(w, "ann", "Broken", 31 * DAY);
    const fine = await seedProject(w, "bo", "Fine", 31 * DAY);
    const repos = forWorkspace(t.db, broken.wsId);

    // Run 1: the room can't be reached. The other project is still purged.
    w.faults.room = (id) => {
      if (id === broken.project.id) throw new Error("Durable Object unavailable");
    };
    const first = await purgeDeletedProjects(w.deps(), NOW);
    expect(first).toEqual({ purged: 1, skipped: 0, failed: [broken.project.id] });
    expect(await rowsFor(fine.project.id)).toEqual(NONE);
    expect(await rowsFor(broken.project.id)).toEqual(ALL);
    // Claimed: even a request whose clock says it is still in the window can't restore it.
    expect(await repos.projects.restore(broken.project.id, ago(2 * DAY))).toBeNull();
    expect(await repos.projects.listTrash(ago(2 * DAY))).toEqual([]);

    // Run 2: R2 fails after deleting part of the files.
    w.faults.room = null;
    w.faults.deleteCalls = 0;
    w.faults.failDeleteOnCall = 2;
    const second = await purgeDeletedProjects(w.deps(), NOW);
    expect(second).toEqual({ purged: 0, skipped: 0, failed: [broken.project.id] });
    expect(broken.own.filter((k) => w.files.has(k)).length).toBeGreaterThan(0);
    expect(broken.own.filter((k) => w.files.has(k)).length).toBeLessThan(broken.own.length);
    expect(await rowsFor(broken.project.id)).toEqual(ALL);

    // Run 3: everything works and the purge completes.
    w.faults.failDeleteOnCall = 0;
    expect(await purgeDeletedProjects(w.deps(), NOW)).toEqual({
      purged: 1,
      skipped: 0,
      failed: [],
    });
    expect(await rowsFor(broken.project.id)).toEqual(NONE);
    for (const key of broken.own) expect(w.files.has(key)).toBe(false);
    expect(w.files.has(broken.shared)).toBe(true);
  });

  it("a restore that lands first keeps the whole project; one that lands after the claim fails", async () => {
    const w = world();
    // Deleted just over 30 days ago by the job's clock, just under by a slower request's.
    const early = await seedProject(w, "ann", "Early", 30 * DAY + 60_000);
    const late = await seedProject(w, "bo", "Late", 30 * DAY + 60_000);
    const slowClock = ago(120_000);

    const earlyRepos = forWorkspace(t.db, early.wsId);
    const restored = await earlyRepos.projects.restore(early.project.id, slowClock);
    expect(restored && "id" in restored).toBe(true);

    const lateRepos = forWorkspace(t.db, late.wsId);
    let raced: unknown = "not tried";
    w.faults.room = async (id) => {
      if (id === late.project.id) raced = await lateRepos.projects.restore(id, slowClock);
    };
    expect(await purgeDeletedProjects(w.deps(), NOW)).toEqual({
      purged: 1,
      skipped: 0,
      failed: [],
    });

    // The early restore won: the project is live and complete, and the job never touched it.
    expect(await rowsFor(early.project.id)).toEqual(ALL);
    expect(await earlyRepos.projects.get(early.project.id)).not.toBeNull();
    for (const key of early.own) expect(w.files.has(key)).toBe(true);
    // The late one lost: it got nothing back, and the project is gone entirely.
    expect(raced).toBeNull();
    expect(await rowsFor(late.project.id)).toEqual(NONE);
    expect(w.rooms).toEqual([late.project.id]);
  });

  it("skips a project restored between the listing and the claim", async () => {
    const w = world();
    const p = await seedProject(w, "ann", "Between", 30 * DAY + 60_000);
    const repos = forWorkspace(t.db, p.wsId);
    const purge = projectPurgeRepo(t.db);
    const cutoff = ago(RESTORE_WINDOW_MS);

    const [listed] = await purge.expired(cutoff, null);
    expect(listed?.id).toBe(p.project.id);
    await repos.projects.restore(p.project.id, ago(120_000));
    expect(await purge.claim(p.project, cutoff, NOW)).toBe(false);
    // Nor can the last step delete a project that was never claimed.
    expect(await purge.remove(p.project)).toBe(false);
    expect(await rowsFor(p.project.id)).toEqual(ALL);
  });
});
