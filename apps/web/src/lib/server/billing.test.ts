import type { WorkspaceContext } from "@zerocanvas/auth";
import { planForWorkspace, signWebhook } from "@zerocanvas/billing";
import { mockPolar, orderPayload, subscriptionPayload } from "@zerocanvas/billing/testing";
import { forWorkspace, webhookEventsRepo, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { BILLING_PRODUCT_KEYS } from "@zerocanvas/protocol";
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

const {
  billingConfig,
  billingStatus,
  handleBillingWebhook,
  MOCK_PRODUCTS,
  MOCK_WEBHOOK_SECRET,
  startCheckout,
  startTrial,
  usageStatus,
} = await import("./billing.ts");
const { PLANS, PRODUCT_KEYS, usagePeriod } = await import("@zerocanvas/billing");

const APP = "https://app.test";
const SECRET = MOCK_WEBHOOK_SECRET;
const provider = mockPolar(APP);
const config = {
  appUrl: APP,
  provider,
  webhookSecret: SECRET,
  products: MOCK_PRODUCTS,
  mock: false,
};

let t: TestDb;
let wsId: string;
let otherWsId: string;

async function context(
  userId: string,
  opts: { verified?: boolean; role?: "owner" | "editor" } = {},
) {
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId, name: userId });
  const fresh = await workspacesRepo(t.db).get(ws.id);
  return {
    user: {
      id: userId,
      name: userId,
      email: `${userId}@example.com`,
      emailVerified: opts.verified ?? true,
    },
    workspace: fresh,
    role: opts.role ?? "owner",
    repos: forWorkspace(t.db, ws.id),
  } as unknown as WorkspaceContext;
}

async function deliver(
  body: unknown,
  opts: { id?: string; secret?: string; at?: Date; signature?: string } = {},
): Promise<Response> {
  const raw = JSON.stringify(body);
  const id = opts.id ?? `evt_${crypto.randomUUID()}`;
  const at = opts.at ?? new Date();
  const ts = Math.floor(at.getTime() / 1000);
  const request = new Request(`${APP}/api/billing/webhooks/polar`, {
    method: "POST",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature":
        opts.signature ?? (await signWebhook(opts.secret ?? SECRET, id, ts, raw)),
    },
    body: raw,
  });
  return handleBillingWebhook(t.db, config, request);
}

const day = 86_400_000;
const sub = (over: Partial<Parameters<typeof subscriptionPayload>[0]> = {}) =>
  subscriptionPayload({
    type: "subscription.active",
    workspaceId: wsId,
    subscriptionId: "sub_1",
    productId: MOCK_PRODUCTS["pro-monthly"],
    status: "active",
    periodStart: new Date(),
    periodEnd: new Date(Date.now() + 30 * day),
    modifiedAt: new Date(),
    ...over,
  });

const plan = async (id = wsId) =>
  planForWorkspace(
    (await workspacesRepo(t.db).get(id)) as NonNullable<
      Awaited<ReturnType<ReturnType<typeof workspacesRepo>["get"]>>
    >,
  );

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "owner", email: "owner@example.com", name: "Owner" });
  await insertTestUser(t.d1, { id: "other", email: "other@example.com", name: "Other" });
  wsId = (await workspacesRepo(t.db).ensurePersonal({ userId: "owner", name: "o" })).id;
  otherWsId = (await workspacesRepo(t.db).ensurePersonal({ userId: "other", name: "x" })).id;
});
afterAll(() => t.dispose());

describe("billing webhook (SECURITY T10)", () => {
  it("rejects forged, re-signed and stale deliveries without changing anything", async () => {
    expect((await deliver(sub(), { secret: "whsec_Zm9yZ2Vk" })).status).toBe(403);
    expect((await deliver(sub(), { signature: "v1,AAAA" })).status).toBe(403);
    expect((await deliver(sub(), { at: new Date(Date.now() - 10 * 60_000) })).status).toBe(403);
    const unsigned = new Request(`${APP}/x`, { method: "POST", body: JSON.stringify(sub()) });
    expect((await handleBillingWebhook(t.db, config, unsigned)).status).toBe(403);
    expect(await plan()).toBe("free");
    expect(await webhookEventsRepo(t.db).count("polar")).toBe(0);
  });

  it("switches Pro on from a verified event, and processes a duplicate delivery once", async () => {
    const body = sub();
    const first = await deliver(body, { id: "evt_dup" });
    expect(first.status).toBe(202);
    expect(await plan()).toBe("pro");
    const again = await deliver(body, { id: "evt_dup" });
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ duplicate: true });
    expect(await webhookEventsRepo(t.db).count("polar")).toBe(1);
    const audits = (await forWorkspace(t.db, wsId).audit.list()).filter(
      (a) => a.action === "billing.subscription",
    );
    expect(audits).toHaveLength(1);
    // Never touches another workspace.
    expect(await plan(otherWsId)).toBe("free");
  });

  it("ignores an older event that arrives late", async () => {
    const late = sub({
      type: "subscription.revoked",
      status: "canceled",
      endedAt: new Date(Date.now() - 2 * day),
      modifiedAt: new Date(Date.now() - day),
    });
    const res = await deliver(late);
    expect(await res.json()).toEqual({ stale: "subscription.revoked" });
    expect(await plan()).toBe("pro");
  });

  it("keeps Pro until the period ends when canceled, and drops it on revoke", async () => {
    await deliver(
      sub({
        type: "subscription.canceled",
        cancelAtPeriodEnd: true,
        modifiedAt: new Date(Date.now() + 1000),
      }),
    );
    expect(await plan()).toBe("pro");
    await deliver(
      sub({
        type: "subscription.revoked",
        status: "canceled",
        endedAt: new Date(),
        modifiedAt: new Date(Date.now() + 2000),
      }),
    );
    expect(await plan()).toBe("free");
  });

  it("ignores products and workspaces it doesn't know, and refuses malformed events", async () => {
    const unknownProduct = await deliver(
      sub({ productId: "prod_someone_else", modifiedAt: new Date(Date.now() + 3000) }),
    );
    expect(await unknownProduct.json()).toEqual({ ignored: "subscription.active" });
    const noWorkspace = await deliver(sub({ workspaceId: "00000000-0000-7000-8000-000000000000" }));
    expect(await noWorkspace.json()).toEqual({ ignored: "subscription.active" });
    expect(await plan()).toBe("free");
    expect((await deliver({ type: "subscription.updated", data: { id: 3 } })).status).toBe(400);
    expect((await deliver({ type: "customer.updated", data: {} })).status).toBe(202);
  });

  it("answers 503 while webhooks aren't set up", async () => {
    const res = await handleBillingWebhook(
      t.db,
      { ...config, webhookSecret: null },
      new Request(`${APP}/x`, { method: "POST", body: "{}" }),
    );
    expect(res.status).toBe(503);
  });
});

describe("checkout, trial and status", () => {
  it("opens checkout for the owner's workspace only, and not twice", async () => {
    const owner = await context("other");
    const out = await startCheckout(owner, config, "pro-yearly", new Request(`${APP}/x`));
    expect(out.url).toContain("/dev/billing/checkout");
    expect(provider.checkouts.at(-1)).toMatchObject({
      workspaceId: otherWsId,
      productId: MOCK_PRODUCTS["pro-yearly"],
      successUrl: `${APP}/settings/billing?checkout={CHECKOUT_ID}`,
    });
    // Checkout alone changes nothing.
    expect(await plan(otherWsId)).toBe("free");
    const editor = await context("other", { role: "editor" });
    await expect(
      startCheckout(editor, config, "pro-monthly", new Request(`${APP}/x`)),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      startCheckout(owner, { ...config, provider: null }, "pro-monthly", new Request(`${APP}/x`)),
    ).rejects.toMatchObject({ code: "BILLING_UNAVAILABLE" });
  });

  it("starts the trial once per account, only with a verified email", async () => {
    await insertTestUser(t.d1, { id: "trial", email: "trial@example.com", name: "T" });
    await expect(startTrial(await context("trial", { verified: false }))).rejects.toMatchObject({
      code: "EMAIL_NOT_VERIFIED",
    });
    const ctx = await context("trial");
    const started = await startTrial(ctx, new Date());
    expect(new Date(started.endsAt).getTime() - Date.now()).toBeGreaterThan(13 * day);
    const ws = (await workspacesRepo(t.db).get(ctx.workspace.id)) as NonNullable<
      WorkspaceContext["workspace"]
    >;
    expect(planForWorkspace(ws)).toBe("pro");
    // Pro already: refused. After it ends: still refused, it's once per account.
    await expect(startTrial(await context("trial"))).rejects.toMatchObject({
      code: "ALREADY_SUBSCRIBED",
    });
    await expect(
      startTrial(await context("trial"), new Date(Date.now() + 20 * day)),
    ).rejects.toMatchObject({
      code: "TRIAL_USED",
    });
    const status = await billingStatus(
      await context("trial"),
      t.db,
      config,
      new Date(Date.now() + 20 * day),
    );
    expect(status).toMatchObject({ plan: "free", trialAvailable: false, trial: { active: false } });
  });

  it("treats +tags and Gmail dots as the same account for the trial", async () => {
    const as = async (userId: string, email: string) => {
      await insertTestUser(t.d1, { id: userId, email, name: userId });
      const ctx = await context(userId);
      return { ...ctx, user: { ...ctx.user, email } };
    };
    await startTrial(await as("alias-1", "jo.doe@gmail.com"));
    await expect(startTrial(await as("alias-2", "JoDoe+2@googlemail.com"))).rejects.toMatchObject({
      code: "TRIAL_USED",
    });
    // Dots only mean nothing at Gmail; elsewhere they are different people.
    await startTrial(await as("alias-3", "jo.doe@example.org"));
    await startTrial(await as("alias-4", "jodoe@example.org"));
  });

  it("reports what Settings → Billing needs", async () => {
    const status = await billingStatus(await context("other"), t.db, config);
    expect(status).toMatchObject({
      plan: "free",
      trialAvailable: true,
      canManage: true,
      checkoutAvailable: true,
      subscription: null,
    });
    expect(status.products.map((p) => p.key)).toEqual([...PRODUCT_KEYS]);
  });
});

describe("billing config", () => {
  const base = { BETTER_AUTH_URL: "https://app.test" };
  it("allows the mock only locally", () => {
    expect(
      billingConfig({ ...base, ZEROCANVAS_ENV: "local", ZEROCANVAS_BILLING_MOCK: "1" }).mock,
    ).toBe(true);
    const staging = billingConfig({
      ...base,
      ZEROCANVAS_ENV: "staging",
      ZEROCANVAS_BILLING_MOCK: "1",
    });
    expect(staging.mock).toBe(false);
    expect(staging.provider).toBeNull();
  });

  it("refuses Polar's sandbox in production", () => {
    const env = {
      ...base,
      ZEROCANVAS_ENV: "production",
      POLAR_ACCESS_TOKEN: "polar_oat_x",
      POLAR_WEBHOOK_SECRET: "whsec_eA==",
      POLAR_SERVER: "sandbox",
    };
    expect(billingConfig(env)).toMatchObject({ provider: null, webhookSecret: null });
    expect(billingConfig({ ...env, POLAR_SERVER: "production" }).webhookSecret).toBe("whsec_eA==");
  });

  it("keeps the product keys in step with the protocol", () => {
    expect([...BILLING_PRODUCT_KEYS]).toEqual([...PRODUCT_KEYS]);
  });
});

describe("usage meters (P10-2)", () => {
  let buyer: WorkspaceContext;
  const period = usagePeriod();
  const calls = async () =>
    (await usageStatus(await context("buyer"))).meters.find((m) => m.id === "mcp-calls");

  beforeAll(async () => {
    await insertTestUser(t.d1, { id: "buyer", email: "buyer@example.com", name: "Buyer" });
    buyer = await context("buyer");
  });

  it("shows this week's MCP calls and the plan's other limits", async () => {
    const status = await usageStatus(buyer);
    expect(status.period).toBe(period);
    expect(new Date(status.resetsAt).getUTCDay()).toBe(1);
    expect(status.meters.map((m) => [m.id, m.limit, m.weekly])).toEqual([
      ["mcp-calls", 150, true],
      ["projects", 3, false],
      ["storage", PLANS.free.limits.assetStorageBytes, false],
      ["files", PLANS.free.limits.assetFiles, false],
    ]);
  });

  it("ignores paid one-off orders: there are no top-up packs", async () => {
    await deliver(sub({ workspaceId: buyer.workspace.id, subscriptionId: "sub_buyer" }));
    const order = orderPayload({
      type: "order.paid",
      workspaceId: buyer.workspace.id,
      orderId: "ord_once",
      productId: "prod_old_pack",
      modifiedAt: new Date(),
    });
    expect(await (await deliver(order)).json()).toEqual({ ignored: "order.paid" });
    expect(await calls()).toMatchObject({ limit: 50_000 });
  });

  it("warns from 80% and is full at 100%", async () => {
    const usage = forWorkspace(t.db, buyer.workspace.id).usage;
    await usage.increment(period, "mcp_calls", 39_999);
    expect(await calls()).toMatchObject({ used: 39_999, level: "ok" });
    await usage.increment(period, "mcp_calls", 1);
    expect(await calls()).toMatchObject({ used: 40_000, level: "warn" });
    await usage.increment(period, "mcp_calls", 10_000);
    expect(await calls()).toMatchObject({ used: 50_000, level: "full" });
  });
});
