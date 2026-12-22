/**
 * Test doubles for billing: an in-memory provider and Polar-shaped webhook payloads. The local
 * mock checkout (`ZEROCANVAS_BILLING_MOCK=1`) uses the same payloads, sent through the real
 * signed webhook endpoint, so Pro is never switched on any other way.
 */
import type { BillingProvider, CheckoutInput } from "./polar.ts";

export type MockPolar = BillingProvider & {
  checkouts: CheckoutInput[];
  portals: string[];
  /** Workspaces that bought something, so they have a portal. */
  customers: Set<string>;
};

/** Checkouts open `${appUrl}/dev/billing/checkout?...`, a local page that plays Polar. */
export function mockPolar(appUrl: string): MockPolar {
  const checkouts: CheckoutInput[] = [];
  const portals: string[] = [];
  const customers = new Set<string>();
  return {
    checkouts,
    portals,
    customers,
    async createCheckout(input) {
      checkouts.push(input);
      const id = `mock_checkout_${crypto.randomUUID()}`;
      const url = new URL("/dev/billing/checkout", appUrl);
      url.searchParams.set("id", id);
      url.searchParams.set("product", input.productId);
      url.searchParams.set("success", input.successUrl);
      url.searchParams.set("return", input.returnUrl);
      return { id, url: url.toString() };
    },
    async createPortal(input) {
      portals.push(input.workspaceId);
      const url = new URL("/dev/billing/portal", appUrl);
      url.searchParams.set("return", input.returnUrl);
      return { url: url.toString() };
    },
  };
}

type SubscriptionPayloadInput = {
  type: string;
  workspaceId: string;
  subscriptionId: string;
  productId: string;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  cancelAtPeriodEnd?: boolean;
  endedAt?: Date | null;
  modifiedAt: Date;
};

/** A webhook body shaped like Polar's subscription events (API 2026-10). */
export function subscriptionPayload(i: SubscriptionPayloadInput) {
  return {
    type: i.type,
    timestamp: i.modifiedAt.toISOString(),
    data: {
      id: i.subscriptionId,
      status: i.status,
      product_id: i.productId,
      customer_id: `cus_${i.workspaceId}`,
      customer: { id: `cus_${i.workspaceId}`, external_id: i.workspaceId },
      metadata: { workspaceId: i.workspaceId },
      recurring_interval: "month",
      current_period_start: i.periodStart.toISOString(),
      current_period_end: i.periodEnd.toISOString(),
      cancel_at_period_end: i.cancelAtPeriodEnd ?? false,
      ended_at: i.endedAt ? i.endedAt.toISOString() : null,
      created_at: i.periodStart.toISOString(),
      modified_at: i.modifiedAt.toISOString(),
    },
  };
}

type OrderPayloadInput = {
  type: string;
  workspaceId: string;
  orderId: string;
  productId: string;
  status?: string;
  billingReason?: string;
  totalAmount?: number;
  refundedAmount?: number;
  modifiedAt: Date;
};

/** A webhook body shaped like Polar's order events (API 2026-10). */
export function orderPayload(i: OrderPayloadInput) {
  const status = i.status ?? "paid";
  return {
    type: i.type,
    timestamp: i.modifiedAt.toISOString(),
    data: {
      id: i.orderId,
      status,
      paid: status === "paid" || status === "refunded" || status === "partially_refunded",
      product_id: i.productId,
      billing_reason: i.billingReason ?? "purchase",
      subscription_id: null,
      customer: { id: `cus_${i.workspaceId}`, external_id: i.workspaceId },
      metadata: { workspaceId: i.workspaceId },
      total_amount: i.totalAmount ?? 1000,
      refunded_amount: i.refundedAmount ?? 0,
      created_at: i.modifiedAt.toISOString(),
      modified_at: i.modifiedAt.toISOString(),
    },
  };
}
