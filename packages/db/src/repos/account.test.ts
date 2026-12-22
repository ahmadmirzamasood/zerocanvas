/**
 * SECURITY T12 (D1 part): deleting an account leaves no row of the user or of the workspaces
 * they own, in any table, and touches nobody else's data. The table list comes from the
 * database itself, so a table added later is checked without editing this test.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, insertTestUser, type TestDb } from "../testing.ts";
import { accountRepo, forWorkspace, type PlanResolver, workspacesRepo } from "./index.ts";

const resolve: PlanResolver = ({ subscription }) =>
  subscription?.status === "active"
    ? { planId: "pro", planExpiresAt: subscription.currentPeriodEnd }
    : { planId: "free", planExpiresAt: null };

let t: TestDb;
let gone: string;
let kept: string;

/** Seeds one row in every workspace table, plus the user's own auth rows. */
async function seed(userId: string, email: string): Promise<string> {
  await insertTestUser(t.d1, { id: userId, email });
  const ws = (await workspacesRepo(t.db).ensurePersonal({ userId, name: userId })).id;
  const r = forWorkspace(t.db, ws);
  const now = Date.now();
  await t.d1
    .prepare(
      "insert into sessions (id, expires_at, token, user_id, created_at, updated_at) values (?, ?, ?, ?, ?, ?)",
    )
    .bind(`s-${userId}`, now + 1e6, `tok-${userId}`, userId, now, now)
    .run();
  await t.d1
    .prepare(
      "insert into accounts (id, account_id, provider_id, user_id, created_at, updated_at) values (?, ?, 'github', ?, ?, ?)",
    )
    .bind(`a-${userId}`, `gh-${userId}`, userId, now, now)
    .run();
  const p = await r.projects.create({
    name: "Site",
    framework: "nextjs",
    templateId: "blank",
    createdBy: userId,
  });
  const rev = await r.revisions.record({
    projectId: p.id,
    frontiers: [],
    snapshotKey: `projects/${p.id}/snapshots/1.loro`,
    authorKind: "user",
    authorIds: [userId],
    changeCount: 1,
    summary: "",
  });
  await r.assets.createWithinLimits(
    {
      id: crypto.randomUUID(),
      projectId: p.id,
      r2Key: `assets/${userId}.png`,
      name: "a.png",
      mime: "image/png",
      bytes: 1,
      width: 1,
      height: 1,
      sha256: "0".repeat(64),
      createdBy: userId,
    },
    { maxFiles: 10, maxBytes: 1e6 },
  );
  await r.comments.create({
    projectId: p.id,
    pageId: "home",
    nodeId: null,
    breakpoint: "desktop",
    x: 0,
    y: 0,
    author: { id: userId, name: userId },
    body: "hi",
    mentions: [],
  });
  await r.skills.createWithinLimit({ name: "S", description: "", body: "b", createdBy: userId }, 5);
  await r.integrations.put("github", { encryptedToken: "sealed" });
  await r.usage.increment("2026-12-07", "mcp_calls");
  await r.projects.createWithinLimit(
    { name: "By agent", framework: "astro", templateId: "blank", createdBy: userId },
    10,
    `grant-${userId}`,
  );
  await r.audit.record({ actorUserId: userId, action: "x", targetType: "project", targetId: p.id });
  const build = await r.builds.create(
    { projectId: p.id, revisionId: rev?.id ?? "", createdBy: userId },
    2,
  );
  await r.tempLinks.save(
    {
      projectId: p.id,
      host: `site-${userId}`,
      nextBuildId: "id" in build ? build.id : null,
      passwordHash: null,
      reviewKey: null,
      badge: true,
      expiresAt: new Date(now + 1e6),
    },
    5,
  );
  await r.publishes.start({
    projectId: p.id,
    provider: "github",
    target: { repo: "r" },
    last: null,
    revisionId: rev?.id ?? "",
    acceptedHead: null,
    createdBy: userId,
  });
  await r.billing.applySubscription(
    {
      provider: "polar",
      subscriptionId: `sub-${userId}`,
      customerId: null,
      productKey: "pro-monthly",
      status: "canceled",
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      endedAt: new Date(),
      providerModifiedAt: new Date(),
    },
    resolve,
  );
  await r.billing.startTrial(
    { emailHash: `h-${userId}`, userId, startedAt: new Date(), endsAt: new Date(now + 1e6) },
    resolve,
  );
  await t.d1
    .prepare(
      "insert into webhook_events (id, provider, type, workspace_id, outcome, received_at) values (?, 'polar', 't', ?, 'applied', ?)",
    )
    .bind(`evt-${userId}`, ws, now)
    .run();
  return ws;
}

/** Every column that names a user or a workspace, across every table. */
async function references(): Promise<{ table: string; column: string }[]> {
  const tables = await t.d1
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like '\\_%' escape '\\' and name not like 'sqlite%'",
    )
    .all<{ name: string }>();
  const out: { table: string; column: string }[] = [];
  for (const { name } of tables.results) {
    const cols = await t.d1.prepare(`pragma table_info(${name})`).all<{ name: string }>();
    for (const c of cols.results)
      if (
        /^(workspace_id|user_id|owner_user_id|created_by|actor_user_id|author_id|resolved_by)$/.test(
          c.name,
        )
      )
        out.push({ table: name, column: c.name });
  }
  return out;
}

async function count(table: string, column: string, values: string[]): Promise<number> {
  const row = await t.d1
    .prepare(
      `select count(*) as n from ${table} where ${column} in (${values.map(() => "?").join(", ")})`,
    )
    .bind(...values)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

beforeAll(async () => {
  t = await createTestDb();
  gone = await seed("gone", "gone@example.com");
  kept = await seed("kept", "kept@example.com");
}, 60_000);
afterAll(() => t.dispose(), 60_000);

describe("account deletion (T12, D1)", () => {
  it("inventories what lives outside D1 and which subscriptions would renew", async () => {
    const inv = await accountRepo(t.db, "gone").inventory();
    expect(inv.workspaceIds).toEqual([gone]);
    expect(inv.projectIds).toHaveLength(2);
    expect(inv.tempLinkHosts).toEqual(["site-gone"]);
    expect(inv.renewing).toEqual([]);
  });

  it("removes every row of the user and their workspaces, and nobody else's", async () => {
    const refs = await references();
    // The seed reaches every table that has a workspace column, so the check below isn't empty.
    for (const { table, column } of refs.filter((r) => r.column === "workspace_id"))
      expect(await count(table, column, [gone]), `${table} seeded`).toBeGreaterThan(0);
    const before = new Map<string, number>();
    for (const { table, column } of refs)
      before.set(`${table}.${column}`, await count(table, column, [kept, "kept"]));

    const repo = accountRepo(t.db, "gone");
    await repo.deleteUser(await repo.ownedWorkspaceIds());

    for (const { table, column } of refs)
      expect(await count(table, column, [gone, "gone"]), `${table}.${column}`).toBe(0);
    expect(await count("users", "id", ["gone"])).toBe(0);
    for (const { table, column } of refs)
      expect(await count(table, column, [kept, "kept"]), `${table}.${column} kept`).toBe(
        before.get(`${table}.${column}`),
      );
    // Kept on purpose: the event id (redeliveries stay no-ops) and the trial's email hash.
    expect(await count("webhook_events", "id", ["evt-gone"])).toBe(1);
    expect(await count("trials", "email_hash", ["h-gone"])).toBe(1);
  }, 60_000);

  it("lists a renewing subscription so deletion can stop and send the user to billing", async () => {
    await insertTestUser(t.d1, { id: "payer", email: "payer@example.com" });
    const ws = (await workspacesRepo(t.db).ensurePersonal({ userId: "payer", name: "P" })).id;
    const sub = {
      provider: "polar" as const,
      subscriptionId: "sub-payer",
      customerId: null,
      productKey: "pro-monthly",
      status: "active",
      currentPeriodStart: null,
      currentPeriodEnd: new Date(Date.now() + 1e9),
      cancelAtPeriodEnd: false,
      endedAt: null,
      providerModifiedAt: new Date(1),
    };
    await forWorkspace(t.db, ws).billing.applySubscription(sub, resolve);
    expect((await accountRepo(t.db, "payer").inventory()).renewing).toEqual([
      { workspaceId: ws, status: "active" },
    ]);
    await forWorkspace(t.db, ws).billing.applySubscription(
      { ...sub, cancelAtPeriodEnd: true, providerModifiedAt: new Date(2) },
      resolve,
    );
    expect((await accountRepo(t.db, "payer").inventory()).renewing).toEqual([]);
  });
});
