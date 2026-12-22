/**
 * Polar (merchant of record, BILLING §4) behind a small interface, with plain `fetch` (no SDK).
 * Facts from Polar's docs (read 2026-12-05): API at `api.polar.sh/v1` or `sandbox-api.polar.sh/v1`
 * with a Bearer organization token; checkouts take `external_customer_id` and `metadata`
 * (copied to the order and subscription); the portal URL comes from a customer session;
 * webhooks follow Standard Webhooks and can arrive twice or out of order.
 */
import { z } from "zod";

export type PolarServer = "sandbox" | "production";

export type CheckoutInput = {
  workspaceId: string;
  productId: string;
  successUrl: string;
  returnUrl: string;
  customerEmail?: string;
  /** The buyer's IP, so Polar picks the right currency and tax when called from a server. */
  customerIp?: string;
};

export type BillingProvider = {
  createCheckout(input: CheckoutInput): Promise<{ id: string; url: string }>;
  /** Customer portal for the workspace's Polar customer; null when it has none yet. */
  createPortal(input: { workspaceId: string; returnUrl: string }): Promise<{ url: string } | null>;
};

export class BillingProviderError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`The payment provider answered ${status}.`);
    this.status = status;
  }
}

const checkoutResponse = z.object({ id: z.string(), url: z.url() });
const sessionResponse = z.object({ customer_portal_url: z.url() });

export function polarProvider(config: {
  accessToken: string;
  server: PolarServer;
  fetch?: typeof fetch;
}): BillingProvider {
  const base =
    config.server === "production" ? "https://api.polar.sh/v1" : "https://sandbox-api.polar.sh/v1";
  const doFetch = config.fetch ?? fetch;
  async function post(path: string, body: unknown): Promise<Response> {
    return doFetch(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.accessToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });
  }
  return {
    async createCheckout(input) {
      const res = await post("/checkouts/", {
        products: [input.productId],
        external_customer_id: input.workspaceId,
        metadata: { workspaceId: input.workspaceId },
        success_url: input.successUrl,
        return_url: input.returnUrl,
        ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
        ...(input.customerIp ? { customer_ip_address: input.customerIp } : {}),
        // Our own 14-day trial needs no card; Polar's would ask for one (API 2026-10).
        allow_trial: false,
      });
      if (!res.ok) throw new BillingProviderError(res.status);
      const parsed = checkoutResponse.parse(await res.json());
      return { id: parsed.id, url: parsed.url };
    },
    async createPortal(input) {
      const res = await post("/customer-sessions/", {
        external_customer_id: input.workspaceId,
        return_url: input.returnUrl,
      });
      if (res.status === 404 || res.status === 422) return null;
      if (!res.ok) throw new BillingProviderError(res.status);
      return { url: sessionResponse.parse(await res.json()).customer_portal_url };
    },
  };
}

/** Standard Webhooks headers, as Polar sends them. */
export type WebhookHeaders = {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
};

/** Seconds a webhook's timestamp may differ from our clock (Standard Webhooks default). */
export const WEBHOOK_TOLERANCE_S = 5 * 60;

/** UTF-8 bytes on their own ArrayBuffer (workers-types and the DOM lib disagree on the type). */
const utf8 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * The HMAC keys a secret may mean. Endpoints made since 2026-09-08 use Standard Webhooks
 * (`whsec_` + base64 key); older ones used the UTF-8 bytes of the whole string. Polar's own
 * SDK tries both, and so do we.
 */
function secretKeys(secret: string): Uint8Array<ArrayBuffer>[] {
  const keys: Uint8Array<ArrayBuffer>[] = [];
  if (secret.startsWith("whsec_")) {
    const decoded = base64ToBytes(secret.slice("whsec_".length));
    if (decoded && decoded.length > 0) keys.push(decoded);
  }
  keys.push(utf8(secret));
  return keys;
}

/**
 * Whether a webhook is genuine: a `v1` HMAC-SHA256 of `id.timestamp.body` under the secret,
 * sent within the tolerance. `crypto.subtle.verify` compares in constant time.
 */
export async function verifyWebhook(
  headers: WebhookHeaders,
  body: string,
  secret: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !secret) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_S) return false;
  const data = utf8(`${id}.${timestamp}.${body}`);
  const signatures = signature
    .split(" ")
    .map((part) => part.split(","))
    .filter(([version, value]) => version === "v1" && value)
    .map(([, value]) => base64ToBytes(value as string))
    .filter((bytes): bytes is Uint8Array<ArrayBuffer> => bytes !== null);
  for (const raw of secretKeys(secret)) {
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    for (const sig of signatures) {
      if (await crypto.subtle.verify("HMAC", key, sig, data)) return true;
    }
  }
  return false;
}

/** Signs a webhook the way Polar does (Standard Webhooks). For tests and the local mock. */
export async function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): Promise<string> {
  const [raw] = secretKeys(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    raw as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, utf8(`${id}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

const date = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const customer = z.looseObject({ id: z.string().optional(), external_id: z.string().nullish() });
const metadata = z.record(z.string(), z.unknown()).nullish();

const subscriptionData = z.looseObject({
  id: z.string(),
  status: z.string(),
  product_id: z.string(),
  customer_id: z.string().optional(),
  customer: customer.optional(),
  metadata,
  current_period_start: date.nullish(),
  current_period_end: date.nullish(),
  cancel_at_period_end: z.boolean().optional(),
  ended_at: date.nullish(),
  created_at: date,
  modified_at: date.nullish(),
});

const orderData = z.looseObject({
  id: z.string(),
  status: z.string(),
  paid: z.boolean().optional(),
  product_id: z.string().nullish(),
  billing_reason: z.string().optional(),
  subscription_id: z.string().nullish(),
  customer: customer.optional(),
  metadata,
  total_amount: z.number().optional(),
  refunded_amount: z.number().optional(),
  created_at: date,
  modified_at: date.nullish(),
});

const envelope = z.looseObject({ type: z.string(), data: z.unknown() });

export type SubscriptionEvent = {
  kind: "subscription";
  type: string;
  workspaceId: string | null;
  subscriptionId: string;
  customerId: string | null;
  productId: string;
  status: string;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
  /** Orders events that arrive out of order: older than what we stored means ignore. */
  modifiedAt: Date;
};

export type OrderEvent = {
  kind: "order";
  type: string;
  workspaceId: string | null;
  orderId: string;
  productId: string | null;
  status: string;
  paid: boolean;
  billingReason: string | null;
  subscriptionId: string | null;
  totalAmount: number;
  refundedAmount: number;
  modifiedAt: Date;
};

export type BillingEvent = SubscriptionEvent | OrderEvent | { kind: "other"; type: string };

function workspaceOf(data: {
  customer?: { external_id?: string | null } | undefined;
  metadata?: Record<string, unknown> | null | undefined;
}): string | null {
  const fromCustomer = data.customer?.external_id;
  if (typeof fromCustomer === "string" && fromCustomer) return fromCustomer;
  const fromMeta = data.metadata?.workspaceId;
  return typeof fromMeta === "string" && fromMeta ? fromMeta : null;
}

/** Normalizes a verified webhook body; throws (zod) when an event we act on is malformed. */
export function parseBillingEvent(json: unknown): BillingEvent {
  const { type, data } = envelope.parse(json);
  if (type.startsWith("subscription.")) {
    const s = subscriptionData.parse(data);
    return {
      kind: "subscription",
      type,
      workspaceId: workspaceOf(s),
      subscriptionId: s.id,
      customerId: s.customer_id ?? s.customer?.id ?? null,
      productId: s.product_id,
      status: s.status,
      currentPeriodStart: s.current_period_start ?? null,
      currentPeriodEnd: s.current_period_end ?? null,
      cancelAtPeriodEnd: s.cancel_at_period_end ?? false,
      endedAt: s.ended_at ?? null,
      modifiedAt: s.modified_at ?? s.created_at,
    };
  }
  if (type.startsWith("order.")) {
    const o = orderData.parse(data);
    return {
      kind: "order",
      type,
      workspaceId: workspaceOf(o),
      orderId: o.id,
      productId: o.product_id ?? null,
      status: o.status,
      paid: o.paid ?? o.status === "paid",
      billingReason: o.billing_reason ?? null,
      subscriptionId: o.subscription_id ?? null,
      totalAmount: o.total_amount ?? 0,
      refundedAmount: o.refunded_amount ?? 0,
      modifiedAt: o.modified_at ?? o.created_at,
    };
  }
  return { kind: "other", type };
}
