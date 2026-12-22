import type { WorkspaceContext } from "@zerocanvas/auth";
import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { vercel } from "@zerocanvas/integrations";
import { mockVercel } from "@zerocanvas/integrations/testing";
import type { JobMessage } from "@zerocanvas/protocol";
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

const { connectVercel, disconnectVercel, finishVercel, publishToVercel, vercelStatus } =
  await import("./vercel.ts");

const APP = "https://app.test";
let t: TestDb;
let users = 0;
let ctx: WorkspaceContext;
let cloud: ReturnType<typeof mockVercel>;
let deps: Parameters<typeof connectVercel>[1];
let jobs: JobMessage[];
let project: { id: string; revisionId: string };

async function newProject() {
  const p = await ctx.repos.projects.create({
    name: "Café site",
    framework: "astro",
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

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(() => t?.dispose());

beforeEach(async () => {
  const id = `user${++users}`;
  await insertTestUser(t.d1, { id, email: `${id}@example.com`, name: id });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: id, name: id });
  ctx = {
    user: { id, name: id, email: `${id}@example.com`, emailVerified: true },
    workspace: { ...ws, plan: "free" },
    repos: forWorkspace(t.db, ws.id),
  } as unknown as WorkspaceContext;
  cloud = mockVercel();
  jobs = [];
  deps = {
    github: {} as NonNullable<typeof deps.github>,
    vercel: vercel({ clientId: "a", clientSecret: "b", slug: "zerocanvas", fetch: cloud.fetch }),
    appUrl: APP,
    secret: "test-key-that-is-long-enough-to-seal-things",
    queue: async (job) => void jobs.push(job),
  };
  project = await newProject();
});

const pro = () => Object.assign(ctx.workspace, { plan: "pro" });
const open = (path: string, cookie = "") => new Request(`${APP}${path}`, { headers: { cookie } });
async function connect(state?: string) {
  const start = await connectVercel(ctx, deps, open(`/connect?project=${project.id}`));
  const sent = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
  return finishVercel(ctx, deps, open(`/callback?code=good&state=${state ?? sent}`, cookie));
}
const status = (id = project.id) => vercelStatus(ctx, deps, id);
const publish = (via: "direct" | "github" = "direct", p = project) =>
  publishToVercel(ctx, deps, p.id, { revisionId: p.revisionId, via });
const row = (provider: "github" | "vercel", id = project.id) =>
  ctx.repos.publishes.get(id, provider);

/** What the jobs worker does for an upload. */
async function deployed() {
  const account = { teamId: "team_1", configurationId: "icfg_1" };
  const target = (await row("vercel"))?.target as { project: string };
  const made = await deps.vercel?.deploy(account, {
    project: target.project,
    framework: "astro",
    files: { a: "1" },
  });
  const last = { deploymentId: made?.id ?? "" };
  await ctx.repos.publishes.finish((await row("vercel"))?.runId ?? "", { last });
  return last.deploymentId;
}

async function chooseRepository() {
  const repo = { id: 5, installationId: 7, fullName: "jane/site", defaultBranch: "main" };
  await ctx.repos.integrations.put("github", {
    encryptedToken: "sealed",
    meta: { login: "jane", repos: [repo] },
  });
  const run = await ctx.repos.publishes.start({
    projectId: project.id,
    provider: "github",
    target: { repo: { id: 5, installationId: 7 }, login: "jane", branch: "main" },
    last: null,
    revisionId: project.revisionId,
    acceptedHead: null,
    createdBy: ctx.user.id,
  });
  const last = { sha: "c1", paths: [], url: "https://github.com/jane/site" };
  if ("runId" in run) await ctx.repos.publishes.finish(run.runId, { last });
}

describe("connecting Vercel", () => {
  it("connects only a sign-in that started here, and disconnects on both sides", async () => {
    await connect("forged");
    expect((await status()).connected).toBe(false);
    const back = await connect();
    expect(back.headers.get("location")).toBe(`${APP}/p/${project.id}?publish=vercel`);
    expect((await status()).connected).toBe(true);
    const stored = JSON.stringify(await ctx.repos.integrations.get("vercel"));
    expect(stored).not.toContain("icfg_1");
    await disconnectVercel(ctx, deps);
    expect((await status()).connected).toBe(false);
  });
});

describe("publishing to Vercel", () => {
  it("uploads the code, follows the build and keeps the site's name", async () => {
    await expect(publish()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await connect();
    expect((await publish()).run).toEqual({ state: "running" });
    await expect(publish()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const id = await deployed();
    expect(await status()).toMatchObject({
      run: { state: "running" },
      logs: ["npm run build", "Compiled"],
    });
    cloud.finish(id, "ERROR", "Command exited with 1");
    expect((await status()).run).toMatchObject({ message: "Command exited with 1" });
    cloud.finish(id);
    expect((await status()).run).toMatchObject({
      state: "done",
      url: expect.stringMatching(/^https:\/\/cafe-site-[a-z0-9]{10}\.vercel\.app$/),
    });
    const target = (await row("vercel"))?.target;
    await publish();
    expect((await row("vercel"))?.target).toEqual(target);
    expect(target).toMatchObject({ badge: true });
  });

  it("allows one project on Free, checked on the server, and no GitHub", async () => {
    await connect();
    await publish();
    const second = await newProject();
    await expect(publish("direct", second)).rejects.toMatchObject({ code: "PLAN_REQUIRED" });
    await expect(publish("github")).rejects.toMatchObject({ code: "PLAN_REQUIRED" });
    expect(jobs).toHaveLength(1);
    // Deleting the published project makes room.
    await ctx.repos.projects.softDelete(project.id);
    await publish("direct", second);
    pro();
    const third = await newProject();
    await publish("direct", third);
    expect((await row("vercel", third.id))?.target).toMatchObject({ badge: false });
  });

  it("links the GitHub repository once, then pushes and follows the commit", async () => {
    pro();
    await connect();
    await expect(publish("github")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await chooseRepository();
    expect((await publish("github")).run).toEqual({ state: "running" });
    expect(cloud.projects).toMatchObject([{ repo: "jane/site" }]);
    const last = { sha: "c2", paths: [], url: "https://github.com/jane/site" };
    await ctx.repos.publishes.finish((await row("github"))?.runId ?? "", { last });
    expect((await status()).run).toEqual({ state: "running" });
    cloud.finish(cloud.commit("prj_1", "c2").id);
    expect((await status()).run).toMatchObject({ state: "done" });
    await publish("github");
    expect(cloud.projects).toHaveLength(1);
  });

  it("keeps other workspaces out", async () => {
    const theirs = project;
    const first = ctx;
    ctx = { ...first, repos: forWorkspace(t.db, "other") } as WorkspaceContext;
    await expect(status(theirs.id)).rejects.toMatchObject({ status: 404 });
    await expect(publish("direct", theirs)).rejects.toMatchObject({ status: 404 });
  });
});
