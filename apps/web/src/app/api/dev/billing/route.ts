import { signWebhook } from "@zerocanvas/billing";
import { subscriptionPayload } from "@zerocanvas/billing/testing";
import { z } from "zod";
import { json, notFound, readJson, withWorkspace } from "@/lib/server/api";
import { billingConfig, MOCK_PRODUCTS } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

const body = z.strictObject({
  action: z.enum(["pay", "cancel", "revoke"]),
  product: z.enum(["pro-monthly", "pro-yearly"]).default("pro-monthly"),
});

async function deliver(appUrl: string, secret: string, payload: unknown, now: Date) {
  const raw = JSON.stringify(payload);
  const id = `mock_evt_${crypto.randomUUID()}`;
  const ts = Math.floor(now.getTime() / 1000);
  const res = await fetch(`${appUrl}/api/billing/webhooks/polar`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": await signWebhook(secret, id, ts, raw),
    },
    body: raw,
  });
  return res.status;
}

/**
 * Local only, with ZEROCANVAS_BILLING_MOCK=1: plays Polar. It sends a signed subscription event
 * to the app's own webhook endpoint, which is the one path that changes a plan, so e2e goes
 * through the same verification and idempotency code as real payments.
 */
export const POST = withWorkspace(async (ctx, request) => {
  const { env } = await getServerContext();
  const config = billingConfig(env as unknown as Record<string, unknown>);
  if (!config.mock || !config.webhookSecret) throw notFound();
  const { action, product } = body.parse(await readJson(request));
  const now = new Date();
  const current = await ctx.repos.billing.subscription();
  const start = current?.currentPeriodStart ?? now;
  const days = product === "pro-yearly" ? 365 : 30;
  const end = current?.currentPeriodEnd ?? new Date(now.getTime() + days * 86_400_000);
  const payload = subscriptionPayload({
    type:
      action === "pay"
        ? "subscription.active"
        : action === "cancel"
          ? "subscription.canceled"
          : "subscription.revoked",
    workspaceId: ctx.workspace.id,
    subscriptionId: current?.subscriptionId ?? `mock_sub_${crypto.randomUUID()}`,
    productId:
      MOCK_PRODUCTS[
        action === "pay" ? product : ((current?.productKey as typeof product) ?? product)
      ],
    status: action === "revoke" ? "canceled" : "active",
    periodStart: action === "pay" ? now : start,
    periodEnd: action === "pay" ? new Date(now.getTime() + days * 86_400_000) : end,
    cancelAtPeriodEnd: action === "cancel",
    endedAt: action === "revoke" ? now : null,
    modifiedAt: now,
  });
  return json({ delivered: await deliver(config.appUrl, config.webhookSecret, payload, now) });
});
