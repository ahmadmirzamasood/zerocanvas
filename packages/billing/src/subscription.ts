/**
 * From a subscription and a trial to the plan stored on the workspace (BILLING §4). Pure:
 * the webhook handler and the trial endpoint call this and write the result in one batch.
 */
import type { PlanState } from "./plans.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Pro trial length; once per account, no card (BILLING §4). */
export const TRIAL_DAYS = 14;
/** A renewal webhook can be late: keep Pro this long past the paid period. */
export const RENEWAL_GRACE_MS = 3 * DAY_MS;
/** The provider retries a failed renewal for days; keep Pro while it does. */
export const PAST_DUE_GRACE_MS = 7 * DAY_MS;

/** Provider subscription statuses (Polar's enum; unknown values are treated as ended). */
export type SubscriptionStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused"
  | "trial_ended";

export type SubscriptionFacts = {
  status: string;
  currentPeriodEnd: Date | null;
  endedAt: Date | null;
};

/**
 * Until when a subscription pays for Pro, or null when it doesn't. A canceled-at-period-end
 * subscription stays `active` until the provider revokes it, so it needs no special case.
 */
export function subscriptionPaidUntil(sub: SubscriptionFacts, now: Date): Date | null {
  const end = sub.currentPeriodEnd?.getTime() ?? now.getTime();
  switch (sub.status) {
    case "active":
    case "trialing":
      return new Date(end + RENEWAL_GRACE_MS);
    case "past_due":
      return new Date(Math.max(end, now.getTime()) + PAST_DUE_GRACE_MS);
    default:
      return sub.endedAt && sub.endedAt.getTime() > now.getTime() ? sub.endedAt : null;
  }
}

/** The plan to store: Pro until the later of what the subscription and the trial cover. */
export function resolvePlan(
  input: { subscription: SubscriptionFacts | null; trialEndsAt: Date | null },
  now: Date,
): PlanState {
  const ends = [
    input.subscription ? subscriptionPaidUntil(input.subscription, now) : null,
    input.trialEndsAt,
  ]
    .filter((d): d is Date => d !== null && d.getTime() > now.getTime())
    .map((d) => d.getTime());
  if (ends.length === 0) return { planId: "free", planExpiresAt: null };
  return { planId: "pro", planExpiresAt: new Date(Math.max(...ends)) };
}

export function trialEnd(start: Date): Date {
  return new Date(start.getTime() + TRIAL_DAYS * DAY_MS);
}

/** Products sold, by our own key. Their provider ids come from the environment. */
export const PRODUCT_KEYS = ["pro-monthly", "pro-yearly"] as const;
export type ProductKey = (typeof PRODUCT_KEYS)[number];

/** Display prices (BILLING §1). The provider's product is the price actually charged. */
export const PRICES: Readonly<Record<ProductKey, { label: string; detail: string }>> = {
  "pro-monthly": { label: "$24 / month", detail: "Billed monthly" },
  "pro-yearly": { label: "$19 / month", detail: "Billed yearly ($228)" },
};
