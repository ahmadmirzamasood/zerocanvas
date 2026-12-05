import type { WorkspaceContext } from "@zerocanvas/auth";
import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { checkSitePassword, type JobMessage, type SiteRecord } from "@zerocanvas/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => {
  class ApiFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return { ApiFailure, notFound: () => new ApiFailure("NOT_FOUND", "not found", 404) };
});

// Every workspace is on Free until subscriptions exist (P10), so the test sets the plan.
vi.mock("@zerocanvas/billing", async (original) => ({
  ...(await original<typeof import("@zerocanvas/billing")>()),
  planForWorkspace: (workspace: { plan?: "free" | "pro" }) => workspace.plan ?? "free",
}));

const { publishTempLink, removeTempLink, tempLinkStatus } = await import("./temp-link.ts");

let t: TestDb;
let free: WorkspaceContext;
let pro: WorkspaceContext;
const kv = new Map<string, string>();
const jobs: Extract<JobMessage, { type: "build" }>[] = [];
const deps = {
  kv: {
    put: async (key: string, value: string) => void kv.set(key, value),
    delete: async (key: string) => void kv.delete(key),
  },
  queue: async (job: JobMessage) => void (job.type === "build" && jobs.push(job)),
  sitesUrl: "https://*.sites.test",
};

async function context(userId: string, plan: "free" | "pro"): Promise<WorkspaceContext> {
  await insertTestUser(t.d1, { id: userId, email: `${userId}@example.com`, name: userId });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId, name: userId });
  return {
    user: { id: userId, name: userId, email: `${userId}@example.com`, emailVerified: true },
    workspace: { ...ws, plan },
    repos: forWorkspace(t.db, ws.id),
  } as unknown as WorkspaceContext;
}

async function project(ctx: WorkspaceContext) {
  const p = await ctx.repos.projects.create({
    name: "My site",
    framework: "nextjs",
    templateId: "blank",
    createdBy: ctx.user.id,
  });
  const revision = await ctx.repos.revisions.record({
    projectId: p.id,
    frontiers: [],
    snapshotKey: "k",
    authorKind: "user",
    authorIds: [ctx.user.id],
    changeCount: 1,
    summary: "",
  });
  return { id: p.id, revisionId: revision?.id ?? "" };
}

/** What the jobs worker does when the build succeeds. */
async function built(ctx: WorkspaceContext) {
  const id = jobs.at(-1)?.buildId ?? "";
  await ctx.repos.builds.claim(id);
  await ctx.repos.builds.finish(id, { files: 1, bytes: 1 });
  await ctx.repos.tempLinks.activate(id);
}

beforeAll(async () => {
  t = await createTestDb();
  free = await context("ann", "free");
  pro = await context("bo", "pro");
}, 60_000);
afterAll(() => t.dispose(), 60_000);
beforeEach(() => {
  kv.clear();
  jobs.length = 0;
});

describe("temporary links", () => {
  it("publishes, keeps the address when publishing again, and removes", async () => {
    const p = await project(free);
    const input = { revisionId: p.revisionId, days: 7, review: false };
    const first = await publishTempLink(free, deps, p.id, input);
    expect(first.link).toMatchObject({ live: false, build: { status: "building" } });
    expect(first.link?.url).toMatch(/^https:\/\/my-site-[a-z0-9]{10}\.sites\.test$/);
    await built(free);
    expect((await tempLinkStatus(free, deps, p.id)).link).toMatchObject({
      live: true,
      build: { status: "ready" },
    });

    const again = await publishTempLink(free, deps, p.id, input);
    expect(again.link).toMatchObject({ url: first.link?.url, live: true });
    expect(kv.size).toBe(1);
    await free.repos.builds.finish(jobs.at(-1)?.buildId ?? "", { error: "TIMEOUT" });
    expect((await tempLinkStatus(free, deps, p.id)).link?.build.status).toBe("failed");

    // Free has one link; another project can't have a second.
    const other = await project(free);
    await expect(
      publishTempLink(free, deps, other.id, {
        revisionId: other.revisionId,
        days: 7,
        review: false,
      }),
    ).rejects.toMatchObject({ code: "LIMIT_REACHED", status: 403 });
    expect(jobs).toHaveLength(2);

    await removeTempLink(free, deps, p.id);
    expect(kv.size).toBe(0);
    expect((await tempLinkStatus(free, deps, p.id)).link).toBeNull();
  });

  it("needs a verified email address (SECURITY: verification before publish)", async () => {
    const p = await project(free);
    const unverified = { ...free, user: { ...free.user, emailVerified: false } };
    await expect(
      publishTempLink(unverified, deps, p.id, { revisionId: p.revisionId, days: 7, review: false }),
    ).rejects.toMatchObject({ code: "EMAIL_NOT_VERIFIED", status: 403 });
    expect((await tempLinkStatus(free, deps, p.id)).link).toBeNull();
  });

  it("keeps to the plan", async () => {
    const p = await project(free);
    const input = { revisionId: p.revisionId, days: 7, review: false };
    await expect(publishTempLink(free, deps, p.id, { ...input, days: 8 })).rejects.toMatchObject({
      code: "LIMIT_REACHED",
    });
    await expect(
      publishTempLink(free, deps, p.id, { ...input, password: "secret" }),
    ).rejects.toMatchObject({ code: "PLAN_REQUIRED" });
    await expect(
      publishTempLink(free, deps, p.id, { ...input, review: true }),
    ).rejects.toMatchObject({ code: "PLAN_REQUIRED" });
    expect(jobs).toHaveLength(0);
  });

  it("sets a password on the version that is online, keeps it, and removes it (Pro)", async () => {
    const p = await project(pro);
    const input = { revisionId: p.revisionId, days: 90, review: false };
    const record = () => JSON.parse([...kv.values()][0] ?? "null") as SiteRecord | null;
    await publishTempLink(pro, deps, p.id, input);
    await built(pro);
    await publishTempLink(pro, deps, p.id, { ...input, password: "secret" });
    await built(pro);
    expect(await checkSitePassword("secret", record()?.passwordHash ?? "")).toBe(true);
    expect(record()?.badge).toBe(false);
    await publishTempLink(pro, deps, p.id, input);
    await built(pro);
    expect(record()?.passwordHash).not.toBeNull();
    await publishTempLink(pro, deps, p.id, { ...input, password: null });
    expect(record()?.passwordHash).toBeNull();
  });

  it("can't touch another workspace's project or versions", async () => {
    const mine = await project(free);
    const theirs = await project(pro);
    const input = { revisionId: theirs.revisionId, days: 1, review: false };
    for (const id of [mine.id, theirs.id])
      await expect(publishTempLink(free, deps, id, input)).rejects.toMatchObject({ status: 404 });
    await expect(tempLinkStatus(free, deps, theirs.id)).rejects.toMatchObject({ status: 404 });
    await removeTempLink(free, deps, theirs.id);
    expect(jobs).toHaveLength(0);
  });

  it("says so when the job can't be queued", async () => {
    const p = await project(free);
    const down = { ...deps, queue: () => Promise.reject(new Error("down")) };
    await expect(
      publishTempLink(free, down, p.id, { revisionId: p.revisionId, days: 1, review: false }),
    ).rejects.toMatchObject({ code: "PUBLISH_UNAVAILABLE" });
    expect((await tempLinkStatus(free, deps, p.id)).link?.build.status).toBe("failed");
  });
});
