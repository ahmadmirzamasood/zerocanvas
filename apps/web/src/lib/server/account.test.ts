import type { WorkspaceContext } from "@zerocanvas/auth";
import { accountRepo, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import type { JobMessage } from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
  return { ApiFailure };
});

const { deleteAccount, exportAccount, EXPORTS_PER_HOUR } = await import("./account.ts");
type Deps = Parameters<typeof deleteAccount>[1];

let t: TestDb;

async function account(id: string) {
  const email = `${id}@example.com`;
  await insertTestUser(t.d1, { id, email, name: id });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: id, name: id });
  const ctx = {
    user: { id, name: id, email, emailVerified: true },
    workspace: ws,
    role: "owner",
    repos: forWorkspace(t.db, ws.id),
  } as unknown as WorkspaceContext;
  const project = await ctx.repos.projects.create({
    name: "Site",
    framework: "nextjs",
    templateId: "landing",
    createdBy: id,
  });
  await ctx.repos.tempLinks.save(
    {
      projectId: project.id,
      host: `site-${id}`,
      nextBuildId: null,
      passwordHash: null,
      reviewKey: null,
      badge: true,
      expiresAt: new Date(Date.now() + 1e6),
    },
    5,
  );
  await ctx.repos.integrations.put("github", { encryptedToken: "sealed-secret", scopes: "repo" });
  return { ctx, project };
}

/** Fake bindings that record what was called, in order. */
function deps(over: Partial<Deps> = {}) {
  const calls: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const d: Deps = {
    db: t.db,
    kv: { delete: async (k) => void calls.push(`kv:${k}`) },
    rooms: {
      purge: async (id) => void calls.push(`room:${id}`),
      document: async (p) => ({ id: p.id, pages: [] }) as never,
    },
    sessions: { purge: async (name) => void calls.push(`session:${name}`) },
    revokeMcp: async (ws) => void calls.push(`mcp:${ws}`),
    queue: async (job: JobMessage) => void calls.push(`queue:${job.type}:${job.workspaceId}`),
    log: (_m, data) => void logs.push(data),
    ...over,
  };
  return { d, calls, logs };
}

const userRow = (id: string) =>
  t.d1.prepare("select count(*) as n from users where id = ?").bind(id).first<{ n: number }>();

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(() => t.dispose(), 60_000);

describe("deleteAccount (T12)", () => {
  it("needs the email typed again, and changes nothing otherwise", async () => {
    const { ctx } = await account("typo");
    const { d, calls } = deps();
    await expect(deleteAccount(ctx, d, { confirm: "someone@else.com" })).rejects.toMatchObject({
      code: "CONFIRMATION_MISMATCH",
      status: 400,
    });
    expect(calls).toEqual([]);
    expect((await userRow("typo"))?.n).toBe(1);
  });

  it("stops while a subscription would renew, before revoking anything", async () => {
    const { ctx } = await account("payer");
    await ctx.repos.billing.applySubscription(
      {
        provider: "polar",
        subscriptionId: "sub-payer",
        customerId: null,
        productKey: "pro-monthly",
        status: "active",
        currentPeriodStart: null,
        currentPeriodEnd: new Date(Date.now() + 1e9),
        cancelAtPeriodEnd: false,
        endedAt: null,
        providerModifiedAt: new Date(),
      },
      () => ({ planId: "pro", planExpiresAt: null }),
    );
    const { d, calls } = deps();
    await expect(deleteAccount(ctx, d, { confirm: "payer@example.com" })).rejects.toMatchObject({
      code: "SUBSCRIPTION_ACTIVE",
      status: 409,
    });
    expect(calls).toEqual([]);
  });

  it("revokes, deletes the rows, then purges rooms, sessions and files; logs no personal data", async () => {
    const { ctx, project } = await account("leaver");
    const ws = ctx.workspace.id;
    const { d, calls, logs } = deps();
    // Case and spaces in the typed address don't matter.
    expect(await deleteAccount(ctx, d, { confirm: "  Leaver@Example.com " })).toEqual({
      workspaces: 1,
      projects: 1,
    });
    expect(calls).toEqual([
      `mcp:${ws}`,
      "kv:site:site-leaver",
      `room:${project.id}`,
      `session:${project.id}:leaver`,
      `queue:purge:${ws}`,
    ]);
    expect((await userRow("leaver"))?.n).toBe(0);
    expect(await accountRepo(t.db, "leaver").ownedWorkspaceIds()).toEqual([]);
    expect(JSON.stringify(logs)).not.toMatch(/leaver/i);
  });

  it("deletes nothing when MCP grants can't be revoked", async () => {
    const { ctx } = await account("mcpdown");
    const { d, calls } = deps({
      revokeMcp: async () => {
        throw Object.assign(new Error("down"), { code: "INTEGRATION_UNAVAILABLE", status: 503 });
      },
    });
    await expect(deleteAccount(ctx, d, { confirm: "mcpdown@example.com" })).rejects.toMatchObject({
      code: "INTEGRATION_UNAVAILABLE",
    });
    expect(calls).toEqual([]);
    expect((await userRow("mcpdown"))?.n).toBe(1);
  });

  it("finishes when a purge fails, and names the project for the operator", async () => {
    const { ctx, project } = await account("halfway");
    const { d, logs } = deps({
      rooms: {
        // Throws before returning a promise, as a broken binding can.
        purge: () => {
          throw new Error("room unreachable");
        },
        document: async () => null,
      },
      queue: () => {
        throw new Error("queue down");
      },
    });
    await deleteAccount(ctx, d, { confirm: "halfway@example.com" });
    expect((await userRow("halfway"))?.n).toBe(0);
    expect(logs.at(-1)).toMatchObject({
      purgeFailed: [`room:${project.id}`],
      filesNotQueued: [ctx.workspace.id],
    });
  });
});

describe("exportAccount", () => {
  it("exports the user's workspaces and projects as JSON, without secrets", async () => {
    const { ctx, project } = await account("exporter");
    await ctx.repos.skills.createWithinLimit(
      { name: "House style", description: "", body: "Rounded corners.", createdBy: "exporter" },
      5,
    );
    const { d } = deps();
    const text = await new Response(await exportAccount(ctx, d)).text();
    const data = JSON.parse(text);
    expect(data).toMatchObject({
      format: "zerocanvas-account-export",
      version: 1,
      user: { id: "exporter", email: "exporter@example.com" },
      workspaces: [
        {
          id: ctx.workspace.id,
          skills: [{ name: "House style", body: "Rounded corners." }],
          integrations: [{ provider: "github", scopes: "repo" }],
          projects: [{ id: project.id, name: "Site", document: { id: project.id } }],
        },
      ],
    });
    expect(text).not.toContain("sealed-secret");
  });

  it(`allows ${EXPORTS_PER_HOUR} exports an hour`, async () => {
    const { ctx } = await account("hoarder");
    const { d } = deps();
    const now = new Date("2026-12-05T10:15:00Z");
    for (let i = 0; i < EXPORTS_PER_HOUR; i++)
      await new Response(await exportAccount(ctx, d, now)).text();
    await expect(exportAccount(ctx, d, now)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
    });
    await new Response(await exportAccount(ctx, d, new Date("2026-12-05T11:00:00Z"))).text();
    // Seven exports against D1: slow on a busy machine (it timed out at 5 s in a full run).
  }, 30_000);
});
