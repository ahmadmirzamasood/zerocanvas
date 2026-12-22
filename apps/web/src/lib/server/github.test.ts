import type { WorkspaceContext } from "@zerocanvas/auth";
import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { githubApp } from "@zerocanvas/integrations";
import { mockGitHub } from "@zerocanvas/integrations/testing";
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

const { connectGitHub, disconnectGitHub, finishGitHub, githubStatus, publishToGitHub } =
  await import("./github.ts");

const APP = "https://app.test";
let t: TestDb;
let pro: WorkspaceContext;
let free: WorkspaceContext;
let other: WorkspaceContext;
let hub: ReturnType<typeof mockGitHub>;
let deps: Parameters<typeof connectGitHub>[1];
let jobs: JobMessage[];
let project: { id: string; revisionId: string };

async function context(id: string, plan: "free" | "pro"): Promise<WorkspaceContext> {
  await insertTestUser(t.d1, { id, email: `${id}@example.com`, name: id });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: id, name: id });
  return {
    user: { id, name: id, email: `${id}@example.com`, emailVerified: true },
    workspace: { ...ws, plan },
    repos: forWorkspace(t.db, ws.id),
  } as unknown as WorkspaceContext;
}

beforeAll(async () => {
  t = await createTestDb();
  pro = await context("pro", "pro");
  free = await context("free", "free");
  other = await context("other", "pro");
}, 60_000);
afterAll(() => t?.dispose());

beforeEach(async () => {
  hub = mockGitHub();
  jobs = [];
  deps = {
    github: githubApp({
      clientId: "a",
      clientSecret: "b",
      privateKey: "unused",
      slug: "zerocanvas",
      fetch: hub.fetch,
    }),
    appUrl: APP,
    secret: "test-key-that-is-long-enough-to-seal-things",
    queue: async (job) => void jobs.push(job),
  };
  await pro.repos.integrations.remove("github");
  const p = await pro.repos.projects.create({
    name: "Site",
    framework: "astro",
    templateId: "blank",
    createdBy: "pro",
  });
  const revision = await pro.repos.revisions.record({
    projectId: p.id,
    frontiers: [],
    snapshotKey: "k",
    authorKind: "user",
    authorIds: ["pro"],
    changeCount: 1,
    summary: "",
  });
  project = { id: p.id, revisionId: revision?.id ?? "" };
});

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
const open = (path: string, cookie = "") => new Request(`${APP}${path}`, { headers: { cookie } });

/** The user clicks Connect, says yes on GitHub and comes back. */
async function connect(change: { code?: string; state?: string } = {}) {
  const start = await connectGitHub(pro, deps, open(`/connect?project=${project.id}`));
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const query = new URLSearchParams({ code: "good", state: state ?? "", ...change });
  return finishGitHub(pro, deps, open(`/callback?${query}`, cookieOf(start)));
}
const status = () => githubStatus(pro, deps.github, project.id);
const push = (change: object = {}, ctx = pro) =>
  publishToGitHub(ctx, deps, project.id, {
    revisionId: project.revisionId,
    repoId: 100,
    branch: "main",
    ...change,
  });

describe("connecting GitHub", () => {
  it("keeps the repositories the user can push to, and no GitHub credential", async () => {
    hub.addRepo({ full_name: "octocat/mine" });
    hub.addRepo({ full_name: "org/read-only", access: { octocat: "read" } });
    const back = await connect();
    expect(back.headers.get("location")).toBe(`${APP}/p/${project.id}?publish=github`);
    expect((await status()).account).toEqual({
      login: "octocat",
      repos: [{ id: 100, name: "octocat/mine", branch: "main" }],
    });
    expect(JSON.stringify(await pro.repos.integrations.get("github"))).not.toMatch(/ghs_|"user"/);
    await disconnectGitHub(pro);
    expect((await status()).account).toBeNull();
  });

  it("connects nothing when the sign-in wasn't started here or was refused", async () => {
    hub.addRepo();
    await connect({ state: "forged" });
    await connect({ code: "used" });
    expect((await status()).account).toBeNull();
  });

  it("sends a user without repositories to choose some, and back to the same project", async () => {
    const res = await connect();
    expect(res.headers.get("location")).toContain("github.com/apps/zerocanvas");
    hub.addRepo();
    const again = await connectGitHub(pro, deps, open("/connect", cookieOf(res)));
    expect(cookieOf(again)).toContain(project.id);
  });

  it("lets a connected user choose other repositories, and starts nothing without a project", async () => {
    const choose = open(`/connect?project=${project.id}&choose=1`);
    const res = await connectGitHub(pro, deps, choose);
    expect(res.headers.get("location")).toContain("github.com/apps/zerocanvas");
    expect(cookieOf(res)).toContain(project.id);
    const stray = await connectGitHub(pro, deps, open("/connect"));
    expect(stray.headers.get("location")).toBe(`${APP}/`);
  });

  it("uses a cookie scripts can't read", async () => {
    const res = await connectGitHub(pro, deps, open(`/connect?project=${project.id}`));
    expect(res.headers.get("set-cookie")).toMatch(/^__Host-.*HttpOnly; SameSite=Lax; Secure$/);
  });
});

describe("publishing to GitHub", () => {
  it("is part of Pro, and only for the workspace's own projects", async () => {
    const request = open(`/connect?project=${project.id}`);
    await expect(connectGitHub(free, deps, request)).rejects.toMatchObject({
      code: "PLAN_REQUIRED",
    });
    await expect(connectGitHub(other, deps, request)).rejects.toMatchObject({ status: 404 });
    await expect(push({}, other)).rejects.toMatchObject({ status: 404 });
    await expect(push({}, { ...pro, workspace: free.workspace })).rejects.toMatchObject({
      code: "PLAN_REQUIRED",
    });
    expect(jobs).toEqual([]);
  });

  it("only pushes to a repository from the user's own list", async () => {
    await expect(push()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    hub.addRepo();
    await connect();
    await expect(push({ repoId: 999 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(jobs).toEqual([]);
  });

  it("queues one run at a time and remembers the last commit of the same branch", async () => {
    hub.addRepo();
    await connect();
    expect((await push()).run).toEqual({ state: "running" });
    await expect(push()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const runs = () => pro.repos.publishes.get(project.id, "github");
    const last = { sha: "c1", paths: [], url: "https://github.com/x" };
    await pro.repos.publishes.finish((await runs())?.runId ?? "", { last });
    expect((await status()).run).toMatchObject({ state: "done", url: last.url });
    await push();
    expect((await runs())?.last).toEqual(last);
    await pro.repos.publishes.finish((await runs())?.runId ?? "", {
      error: "BRANCH_MOVED",
      movedTo: "c2",
    });
    expect((await status()).run).toMatchObject({ state: "failed", movedTo: "c2" });
    await push({ branch: "site" });
    expect((await runs())?.last).toBeNull();
    expect(jobs).toHaveLength(3);
  });
});
