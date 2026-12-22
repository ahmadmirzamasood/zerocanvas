import { describe, expect, it } from "vitest";
import { parseBillingEvent, polarProvider, signWebhook, verifyWebhook } from "./polar.ts";
import {
  PAST_DUE_GRACE_MS,
  RENEWAL_GRACE_MS,
  resolvePlan,
  subscriptionPaidUntil,
  trialEnd,
} from "./subscription.ts";
import { orderPayload, subscriptionPayload } from "./testing.ts";

// Standard Webhooks' published example: secret, id, timestamp, body and signature.
const SW_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const SW_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const SW_TS = 1614265330;
const SW_BODY = '{"test": 2432232314}';
const SW_SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

describe("verifyWebhook", () => {
  const headers = { id: SW_ID, timestamp: String(SW_TS), signature: SW_SIG };
  const at = new Date(SW_TS * 1000);

  it("accepts the Standard Webhooks reference signature", async () => {
    expect(await verifyWebhook(headers, SW_BODY, SW_SECRET, at)).toBe(true);
    // Several signatures, one valid (key rotation).
    expect(
      await verifyWebhook({ ...headers, signature: `v1,AAAA ${SW_SIG}` }, SW_BODY, SW_SECRET, at),
    ).toBe(true);
  });

  it("rejects a changed body, id, secret or signature, and stale timestamps", async () => {
    expect(await verifyWebhook(headers, `${SW_BODY} `, SW_SECRET, at)).toBe(false);
    expect(await verifyWebhook({ ...headers, id: "msg_other" }, SW_BODY, SW_SECRET, at)).toBe(
      false,
    );
    expect(await verifyWebhook(headers, SW_BODY, "whsec_b3RoZXJzZWNyZXQ=", at)).toBe(false);
    expect(
      await verifyWebhook({ ...headers, signature: "v1,bm9wZQ==" }, SW_BODY, SW_SECRET, at),
    ).toBe(false);
    expect(
      await verifyWebhook(
        { ...headers, signature: SW_SIG.replace("v1", "v2") },
        SW_BODY,
        SW_SECRET,
        at,
      ),
    ).toBe(false);
    const late = new Date((SW_TS + 301) * 1000);
    expect(await verifyWebhook(headers, SW_BODY, SW_SECRET, late)).toBe(false);
    expect(await verifyWebhook({ ...headers, signature: null }, SW_BODY, SW_SECRET, at)).toBe(
      false,
    );
    expect(await verifyWebhook(headers, SW_BODY, "", at)).toBe(false);
  });

  it("also accepts Polar's older scheme (the whole secret string as the key)", async () => {
    const secret = "polar_legacy_secret";
    const sig = await signWebhook(secret, "evt_1", SW_TS, "{}");
    expect(
      await verifyWebhook(
        { id: "evt_1", timestamp: String(SW_TS), signature: sig },
        "{}",
        secret,
        at,
      ),
    ).toBe(true);
  });

  it("round-trips with signWebhook", async () => {
    const sig = await signWebhook(SW_SECRET, SW_ID, SW_TS, SW_BODY);
    expect(sig).toBe(SW_SIG);
  });
});

describe("parseBillingEvent", () => {
  const now = new Date("2026-12-05T10:00:00Z");

  it("normalizes subscription events and finds the workspace", () => {
    const e = parseBillingEvent(
      subscriptionPayload({
        type: "subscription.active",
        workspaceId: "ws_1",
        subscriptionId: "sub_1",
        productId: "prod_m",
        status: "active",
        periodStart: now,
        periodEnd: new Date("2027-01-05T10:00:00Z"),
        modifiedAt: now,
      }),
    );
    expect(e).toMatchObject({
      kind: "subscription",
      workspaceId: "ws_1",
      subscriptionId: "sub_1",
      productId: "prod_m",
      status: "active",
      cancelAtPeriodEnd: false,
    });
  });

  it("normalizes orders and ignores other event types", () => {
    const e = parseBillingEvent(
      orderPayload({
        type: "order.paid",
        workspaceId: "ws_1",
        orderId: "ord_1",
        productId: "p",
        modifiedAt: now,
      }),
    );
    expect(e).toMatchObject({ kind: "order", orderId: "ord_1", paid: true, workspaceId: "ws_1" });
    expect(parseBillingEvent({ type: "customer.updated", data: {} })).toEqual({
      kind: "other",
      type: "customer.updated",
    });
  });

  it("throws on malformed events it acts on", () => {
    expect(() => parseBillingEvent({ type: "subscription.updated", data: { id: 1 } })).toThrow();
    expect(() => parseBillingEvent({ nope: true })).toThrow();
  });
});

describe("resolvePlan", () => {
  const now = new Date("2026-12-05T10:00:00Z");
  const end = new Date("2027-01-05T10:00:00Z");

  it("keeps Pro through the paid period plus grace, including cancel-at-period-end", () => {
    const active = { status: "active", currentPeriodEnd: end, endedAt: null };
    expect(subscriptionPaidUntil(active, now)?.getTime()).toBe(end.getTime() + RENEWAL_GRACE_MS);
    expect(resolvePlan({ subscription: active, trialEndsAt: null }, now)).toEqual({
      planId: "pro",
      planExpiresAt: new Date(end.getTime() + RENEWAL_GRACE_MS),
    });
  });

  it("gives a failed renewal a grace period, and nothing after revocation", () => {
    const pastDue = { status: "past_due", currentPeriodEnd: now, endedAt: null };
    expect(subscriptionPaidUntil(pastDue, now)?.getTime()).toBe(now.getTime() + PAST_DUE_GRACE_MS);
    const revoked = { status: "canceled", currentPeriodEnd: end, endedAt: now };
    expect(resolvePlan({ subscription: revoked, trialEndsAt: null }, now)).toEqual({
      planId: "free",
      planExpiresAt: null,
    });
  });

  it("uses whichever of trial and subscription lasts longer", () => {
    const trial = trialEnd(now);
    expect(resolvePlan({ subscription: null, trialEndsAt: trial }, now)).toEqual({
      planId: "pro",
      planExpiresAt: trial,
    });
    const expired = new Date(now.getTime() - 1);
    expect(resolvePlan({ subscription: null, trialEndsAt: expired }, now).planId).toBe("free");
  });
});

describe("polarProvider", () => {
  it("creates checkouts with our workspace as the external customer and no Polar trial", async () => {
    const calls: { url: string; body: unknown; auth: string | null }[] = [];
    const provider = polarProvider({
      accessToken: "polar_oat_test",
      server: "sandbox",
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          body: JSON.parse(String(init.body)),
          auth: new Headers(init.headers).get("authorization"),
        });
        return Response.json(
          { id: "chk_1", url: "https://sandbox.polar.sh/checkout/chk_1" },
          { status: 201 },
        );
      }) as unknown as typeof fetch,
    });
    const out = await provider.createCheckout({
      workspaceId: "ws_1",
      productId: "prod_m",
      successUrl: "https://app/settings/billing?checkout={CHECKOUT_ID}",
      returnUrl: "https://app/settings/billing",
    });
    expect(out).toEqual({ id: "chk_1", url: "https://sandbox.polar.sh/checkout/chk_1" });
    expect(calls[0]?.url).toBe("https://sandbox-api.polar.sh/v1/checkouts/");
    expect(calls[0]?.auth).toBe("Bearer polar_oat_test");
    expect(calls[0]?.body).toMatchObject({
      products: ["prod_m"],
      external_customer_id: "ws_1",
      metadata: { workspaceId: "ws_1" },
      allow_trial: false,
    });
  });

  it("returns no portal for a workspace Polar doesn't know", async () => {
    const provider = polarProvider({
      accessToken: "t",
      server: "production",
      fetch: (async () => new Response("{}", { status: 422 })) as unknown as typeof fetch,
    });
    expect(await provider.createPortal({ workspaceId: "ws", returnUrl: "https://app" })).toBeNull();
  });
});
