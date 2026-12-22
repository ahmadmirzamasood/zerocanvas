import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, insertTestUser, type TestDb } from "../testing.ts";
import {
  forWorkspace,
  type PlanResolver,
  type SubscriptionInput,
  TRIAL_USED,
  trialUsed,
  webhookEventsRepo,
  workspacesRepo,
} from "./index.ts";

// A stand-in for @zerocanvas/billing's resolvePlan: Pro while active or in a trial.
const resolve: PlanResolver = ({ subscription, trialEndsAt }) =>
  subscription?.status === "active"
    ? { planId: "pro", planExpiresAt: subscription.currentPeriodEnd }
    : trialEndsAt
      ? { planId: "pro", planExpiresAt: trialEndsAt }
      : { planId: "free", planExpiresAt: null };

const sub = (over: Partial<SubscriptionInput>): SubscriptionInput => ({
  provider: "polar",
  subscriptionId: "sub_1",
  customerId: "cus_1",
  productKey: "pro-monthly",
  status: "active",
  currentPeriodStart: new Date("2026-12-01T00:00:00Z"),
  currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
  cancelAtPeriodEnd: false,
  endedAt: null,
  providerModifiedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

let t: TestDb;
let wsA: string;
let wsB: string;
beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "user-a", email: "a@example.com" });
  await insertTestUser(t.d1, { id: "user-b", email: "b@example.com" });
  wsA = (await workspacesRepo(t.db).ensurePersonal({ userId: "user-a", name: "A" })).id;
  wsB = (await workspacesRepo(t.db).ensurePersonal({ userId: "user-b", name: "B" })).id;
});
afterAll(() => t.dispose());

describe("billingRepo", () => {
  it("starts every workspace on Free", async () => {
    const ws = await workspacesRepo(t.db).get(wsA);
    expect(ws).toMatchObject({ planId: "free", planExpiresAt: null });
  });

  it("stores a subscription and the plan it gives, only for its own workspace", async () => {
    const billing = forWorkspace(t.db, wsA).billing;
    expect(await billing.applySubscription(sub({}), resolve)).toBe("applied");
    expect(await workspacesRepo(t.db).get(wsA)).toMatchObject({
      planId: "pro",
      planExpiresAt: new Date("2027-01-01T00:00:00Z"),
    });
    expect(await workspacesRepo(t.db).get(wsB)).toMatchObject({ planId: "free" });
    expect(await forWorkspace(t.db, wsB).billing.subscription()).toBeNull();
  });

  it("ignores events older than the stored one, and reapplying the same is harmless", async () => {
    const billing = forWorkspace(t.db, wsA).billing;
    const older = sub({ status: "canceled", providerModifiedAt: new Date("2026-11-30T00:00:00Z") });
    expect(await billing.applySubscription(older, resolve)).toBe("stale");
    expect((await billing.subscription())?.status).toBe("active");
    expect(await billing.applySubscription(sub({}), resolve)).toBe("applied");
    const revoked = sub({
      status: "canceled",
      endedAt: new Date("2026-12-10T00:00:00Z"),
      providerModifiedAt: new Date("2026-12-10T00:00:00Z"),
    });
    expect(await billing.applySubscription(revoked, resolve)).toBe("applied");
    expect(await workspacesRepo(t.db).get(wsA)).toMatchObject({ planId: "free" });
  });

  it("keeps the newest event's plan when an older one is handled at the same time", async () => {
    await insertTestUser(t.d1, { id: "user-race", email: "race@example.com" });
    const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "user-race", name: "R" });
    const billing = forWorkspace(t.db, ws.id).billing;
    const subscriptionId = "sub_race";
    const revoked = sub({
      subscriptionId,
      status: "canceled",
      providerModifiedAt: new Date("2026-12-10T00:00:00Z"),
    });
    // Both read "nothing stored" before either writes.
    await Promise.all([
      billing.applySubscription(revoked, resolve),
      billing.applySubscription(sub({ subscriptionId }), resolve),
    ]);
    expect((await billing.subscription())?.status).toBe("canceled");
    expect(await workspacesRepo(t.db).get(ws.id)).toMatchObject({ planId: "free" });
  });

  it("starts a trial once per email hash, even from two workspaces at once", async () => {
    const start = new Date("2026-12-05T00:00:00Z");
    const ends = new Date("2026-12-19T00:00:00Z");
    const results = await Promise.all([
      forWorkspace(t.db, wsB).billing.startTrial(
        { emailHash: "h-b", userId: "user-b", startedAt: start, endsAt: ends },
        resolve,
      ),
      forWorkspace(t.db, wsB).billing.startTrial(
        { emailHash: "h-b", userId: "user-b", startedAt: start, endsAt: ends },
        resolve,
      ),
    ]);
    expect(results.filter((r) => r === TRIAL_USED)).toHaveLength(1);
    expect(await trialUsed(t.db, "h-b")).toBe(true);
    expect(await trialUsed(t.db, "h-other")).toBe(false);
    expect(await workspacesRepo(t.db).get(wsB)).toMatchObject({
      planId: "pro",
      planExpiresAt: ends,
    });
    expect(await forWorkspace(t.db, wsB).billing.refreshPlan(resolve)).toEqual({
      planId: "pro",
      planExpiresAt: ends,
    });
  });
});

describe("webhookEventsRepo", () => {
  it("records each delivery once", async () => {
    const repo = webhookEventsRepo(t.db);
    const e = {
      id: "polar:evt_1",
      provider: "polar",
      type: "subscription.active",
      workspaceId: wsA,
      outcome: "applied" as const,
      receivedAt: new Date(),
    };
    expect(await repo.seen(e.id)).toBe(false);
    await repo.record(e);
    await repo.record(e);
    expect(await repo.seen(e.id)).toBe(true);
    expect(await repo.count("polar")).toBe(1);
  });
});

describe("projects after a downgrade", () => {
  it("keeps the newest projects editable and the rest read-only", async () => {
    const projects = forWorkspace(t.db, wsA).projects;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await projects.createWithinLimit(
        {
          name: `P${i}`,
          framework: "nextjs",
          templateId: "blank",
          createdBy: "user-a",
          now: new Date(Date.UTC(2026, 0, 1 + i)),
        },
        Number.POSITIVE_INFINITY,
      );
      if ("limitReached" in p) throw new Error("limit");
      ids.push(p.id);
    }
    const readOnly = await projects.readOnlyIds(3);
    expect([...readOnly].sort()).toEqual([ids[0], ids[1]].sort());
    expect(await projects.isEditable(ids[4] as string, 3)).toBe(true);
    expect(await projects.isEditable(ids[0] as string, 3)).toBe(false);
    expect((await projects.readOnlyIds(Number.POSITIVE_INFINITY)).size).toBe(0);
  });
});
