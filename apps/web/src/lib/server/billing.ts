import "server-only";
/**
 * Billing (BILLING §4, P10-1): hosted checkout and portal, the Pro trial, and the webhook that
 * is the only thing allowed to turn a paid plan on or off. A browser coming back from checkout
 * changes nothing; it only waits for the webhook.
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import {
  type BillingProvider,
  BillingProviderError,
  METRICS,
  nextPeriodStart,
  PLANS,
  PRICES,
  PRODUCT_KEYS,
  type ProductKey,
  parseBillingEvent,
  planForWorkspace,
  polarProvider,
  resolvePlan,
  trialEnd,
  UNLIMITED,
  usageLevel,
  usagePeriod,
  verifyWebhook,
} from "@zerocanvas/billing";
import { mockPolar } from "@zerocanvas/billing/testing";
import {
  type Db,
  forWorkspace,
  type PlanResolver,
  trialUsed,
  webhookEventsRepo,
  workspacesRepo,
} from "@zerocanvas/db";
import type { BillingStatus, UsageMeter, UsageStatus } from "@zerocanvas/protocol";
import { z } from "zod";
import { ApiFailure } from "./api";

const envSchema = z.object({
  ZEROCANVAS_ENV: z.enum(["local", "staging", "production"]),
  BETTER_AUTH_URL: z.url(),
  ZEROCANVAS_BILLING_MOCK: z.string().optional(),
  POLAR_SERVER: z.enum(["sandbox", "production"]).optional(),
  POLAR_ACCESS_TOKEN: z.string().optional(),
  POLAR_WEBHOOK_SECRET: z.string().optional(),
  POLAR_PRODUCT_PRO_MONTHLY: z.string().optional(),
  POLAR_PRODUCT_PRO_YEARLY: z.string().optional(),
});

/** The local mock's webhook secret and product ids (local only, like the other mocks). */
export const MOCK_WEBHOOK_SECRET = "whsec_bG9jYWwtZGV2LW9ubHktYmlsbGluZy13ZWJob29rLXNlY3JldA==";
export const MOCK_PRODUCTS: Record<ProductKey, string> = {
  "pro-monthly": "mock_pro_monthly",
  "pro-yearly": "mock_pro_yearly",
};

export type BillingConfig = {
  appUrl: string;
  /** Null when payments aren't set up on this server (checkout says so). */
  provider: BillingProvider | null;
  webhookSecret: string | null;
  products: Partial<Record<ProductKey, string>>;
  mock: boolean;
};

/**
 * Reads the billing env. The mock is local only; production must talk to Polar's production
 * API, so a sandbox token can't end up taking real orders' place (and the reverse).
 */
export function billingConfig(env: Record<string, unknown>): BillingConfig {
  const e = envSchema.parse(env);
  const appUrl = new URL(e.BETTER_AUTH_URL).origin;
  const mock = e.ZEROCANVAS_ENV === "local" && e.ZEROCANVAS_BILLING_MOCK === "1";
  if (mock)
    return {
      appUrl,
      provider: mockPolar(appUrl),
      webhookSecret: MOCK_WEBHOOK_SECRET,
      products: MOCK_PRODUCTS,
      mock,
    };
  const server = e.POLAR_SERVER ?? "sandbox";
  const safe = e.ZEROCANVAS_ENV !== "production" || server === "production";
  const products: Partial<Record<ProductKey, string>> = {};
  if (e.POLAR_PRODUCT_PRO_MONTHLY) products["pro-monthly"] = e.POLAR_PRODUCT_PRO_MONTHLY;
  if (e.POLAR_PRODUCT_PRO_YEARLY) products["pro-yearly"] = e.POLAR_PRODUCT_PRO_YEARLY;
  return {
    appUrl,
    provider:
      safe && e.POLAR_ACCESS_TOKEN
        ? polarProvider({ accessToken: e.POLAR_ACCESS_TOKEN, server })
        : null,
    webhookSecret: safe ? (e.POLAR_WEBHOOK_SECRET ?? null) : null,
    products,
    mock: false,
  };
}

export function productKeyFor(config: BillingConfig, providerProductId: string): ProductKey | null {
  return PRODUCT_KEYS.find((k) => config.products[k] === providerProductId) ?? null;
}

const resolver =
  (now: Date): PlanResolver =>
  ({ subscription, trialEndsAt }) =>
    resolvePlan({ subscription, trialEndsAt }, now);

/** One mailbox, one spelling: `+tags` are dropped, and dots too where Gmail ignores them. */
function mailbox(email: string): string {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  let local = address.slice(0, at).split("+")[0] ?? "";
  let domain = address.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replaceAll(".", "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** A one-way hash of the normalized address: trials are once per account, kept after deletion. */
export async function emailHash(email: string): Promise<string> {
  const data = new TextEncoder().encode(`zerocanvas-trial:${mailbox(email)}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const unavailable = () =>
  new ApiFailure(
    "BILLING_UNAVAILABLE",
    "Payments aren't set up on this server yet, so plans can't be bought here.",
    503,
  );

function requireOwner(ctx: WorkspaceContext) {
  if (ctx.role !== "owner")
    throw new ApiFailure("FORBIDDEN", "Only the workspace owner can change its plan.", 403);
}

const PAYING = new Set(["active", "trialing", "past_due"]);

export async function billingStatus(
  ctx: WorkspaceContext,
  db: Db,
  config: BillingConfig,
  now: Date = new Date(),
): Promise<BillingStatus> {
  const [subscription, trial, used] = await Promise.all([
    ctx.repos.billing.subscription(),
    ctx.repos.billing.trial(),
    trialUsed(db, await emailHash(ctx.user.email)),
  ]);
  const plan = planForWorkspace(ctx.workspace, now);
  const paying = subscription !== null && PAYING.has(subscription.status);
  return {
    plan,
    planName: PLANS[plan].name,
    planExpiresAt: plan === "pro" ? (ctx.workspace.planExpiresAt?.toISOString() ?? null) : null,
    subscription: subscription
      ? {
          productKey: subscription.productKey as ProductKey,
          status: subscription.status,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
          currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
        }
      : null,
    trial: trial
      ? { endsAt: trial.endsAt.toISOString(), active: trial.endsAt.getTime() > now.getTime() }
      : null,
    trialAvailable: !used && !paying && plan === "free",
    canManage: ctx.role === "owner",
    checkoutAvailable: config.provider !== null && PRODUCT_KEYS.every((k) => config.products[k]),
    products: PRODUCT_KEYS.map((key) => ({ key, ...PRICES[key] })),
  };
}

export async function startCheckout(
  ctx: WorkspaceContext,
  config: BillingConfig,
  product: ProductKey,
  request: Request,
): Promise<{ url: string }> {
  requireOwner(ctx);
  const productId = config.products[product];
  if (!config.provider || !productId) throw unavailable();
  const subscription = await ctx.repos.billing.subscription();
  if (subscription && PAYING.has(subscription.status))
    throw new ApiFailure(
      "ALREADY_SUBSCRIBED",
      "This workspace already has a subscription. Change it in Manage billing.",
      409,
    );
  try {
    return await config.provider.createCheckout({
      workspaceId: ctx.workspace.id,
      productId,
      successUrl: `${config.appUrl}/settings/billing?checkout={CHECKOUT_ID}`,
      returnUrl: `${config.appUrl}/settings/billing`,
      customerEmail: ctx.user.email,
      customerIp: request.headers.get("cf-connecting-ip") ?? undefined,
    });
  } catch (e) {
    if (e instanceof BillingProviderError) throw providerDown();
    throw e;
  }
}

const providerDown = () =>
  new ApiFailure(
    "BILLING_PROVIDER_ERROR",
    "Couldn't reach the payment provider. Nothing was charged; try again in a minute.",
    502,
  );

export async function openPortal(
  ctx: WorkspaceContext,
  config: BillingConfig,
): Promise<{ url: string }> {
  requireOwner(ctx);
  if (!config.provider) throw unavailable();
  try {
    const portal = await config.provider.createPortal({
      workspaceId: ctx.workspace.id,
      returnUrl: `${config.appUrl}/settings/billing`,
    });
    if (!portal)
      throw new ApiFailure("NOT_FOUND", "This workspace hasn't bought anything yet.", 404);
    return portal;
  } catch (e) {
    if (e instanceof BillingProviderError) throw providerDown();
    throw e;
  }
}

/** Settings → Usage: every metered limit with this week's use. */
export async function usageStatus(
  ctx: WorkspaceContext,
  now: Date = new Date(),
): Promise<UsageStatus> {
  const plan = planForWorkspace(ctx.workspace, now);
  const limits = PLANS[plan].limits;
  const period = usagePeriod(now);
  const [calls, projects, storage] = await Promise.all([
    ctx.repos.usage.get(period, METRICS.mcpCalls),
    ctx.repos.projects.countActive(),
    ctx.repos.assets.usage(),
  ]);
  const meter = (m: Omit<UsageMeter, "level" | "limit"> & { limit: number }): UsageMeter => ({
    ...m,
    limit: m.limit === UNLIMITED ? null : m.limit,
    level: usageLevel(m.used, m.limit),
  });
  return {
    plan,
    planName: PLANS[plan].name,
    period,
    resetsAt: nextPeriodStart(now).toISOString(),
    meters: [
      meter({
        id: "mcp-calls",
        label: "MCP calls",
        used: calls,
        limit: limits.mcpCallsPerWeek,
        weekly: true,
        unit: "count",
      }),
      meter({
        id: "projects",
        label: "Projects",
        used: projects,
        limit: limits.projects,
        weekly: false,
        unit: "count",
      }),
      meter({
        id: "storage",
        label: "Asset storage",
        used: storage.bytes,
        limit: limits.assetStorageBytes,
        weekly: false,
        unit: "bytes",
      }),
      meter({
        id: "files",
        label: "Asset files",
        used: storage.files,
        limit: limits.assetFiles,
        weekly: false,
        unit: "count",
      }),
    ],
  };
}

/** The 14-day Pro trial: once per account, verified email, no card (BILLING §4). */
export async function startTrial(ctx: WorkspaceContext, now: Date = new Date()) {
  requireOwner(ctx);
  if (ctx.user.emailVerified !== true)
    throw new ApiFailure(
      "EMAIL_NOT_VERIFIED",
      "Verify your email address first; the link is in your inbox.",
      403,
    );
  if (planForWorkspace(ctx.workspace, now) === "pro")
    throw new ApiFailure("ALREADY_SUBSCRIBED", "This workspace is already on Pro.", 409);
  const result = await ctx.repos.billing.startTrial(
    {
      emailHash: await emailHash(ctx.user.email),
      userId: ctx.user.id,
      startedAt: now,
      endsAt: trialEnd(now),
    },
    resolver(now),
  );
  if ("trialUsed" in result)
    throw new ApiFailure("TRIAL_USED", "This account has already had its Pro trial.", 409);
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "billing.trial",
    targetType: "workspace",
    targetId: ctx.workspace.id,
    meta: { endsAt: result.endsAt.toISOString() },
    now,
  });
  return { endsAt: result.endsAt.toISOString() };
}

/** Bigger than any Polar event; anything larger is refused before it is read in full. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

const accepted = (body: Record<string, unknown>) =>
  Response.json(body, { status: 202, headers: { "cache-control": "no-store" } });
const refused = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });

/**
 * Polar's webhook (SECURITY T10). Unsigned, mis-signed or stale deliveries get 403 and change
 * nothing. A delivery already handled answers 202 without doing anything again, and every
 * write it makes is idempotent anyway (subscriptions keep the newest provider state).
 */
export async function handleBillingWebhook(
  db: Db,
  config: BillingConfig,
  request: Request,
  now: Date = new Date(),
): Promise<Response> {
  if (!config.webhookSecret) return refused(503, "Billing webhooks aren't set up on this server.");
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_WEBHOOK_BYTES) return refused(413, "Too large.");
  const body = await request.text();
  if (body.length > MAX_WEBHOOK_BYTES) return refused(413, "Too large.");
  const headers = {
    id: request.headers.get("webhook-id"),
    timestamp: request.headers.get("webhook-timestamp"),
    signature: request.headers.get("webhook-signature"),
  };
  if (!(await verifyWebhook(headers, body, config.webhookSecret, now)))
    return refused(403, "Invalid signature.");
  const eventId = `polar:${headers.id}`;
  const events = webhookEventsRepo(db);
  if (await events.seen(eventId)) return accepted({ duplicate: true });

  let event: ReturnType<typeof parseBillingEvent>;
  try {
    event = parseBillingEvent(JSON.parse(body));
  } catch {
    return refused(400, "Malformed event.");
  }
  const record = (workspaceId: string | null, outcome: "applied" | "ignored" | "stale") =>
    events.record({
      id: eventId,
      provider: "polar",
      type: event.type,
      workspaceId,
      outcome,
      receivedAt: now,
    });

  if (event.kind !== "subscription") {
    await record(null, "ignored");
    return accepted({ ignored: event.type });
  }
  const productKey = productKeyFor(config, event.productId);
  const workspace = event.workspaceId ? await workspacesRepo(db).get(event.workspaceId) : null;
  if (!productKey || !workspace) {
    await record(workspace?.id ?? null, "ignored");
    return accepted({ ignored: event.type });
  }
  const repos = forWorkspace(db, workspace.id);
  const outcome = await repos.billing.applySubscription(
    {
      provider: "polar",
      subscriptionId: event.subscriptionId,
      customerId: event.customerId,
      productKey,
      status: event.status,
      currentPeriodStart: event.currentPeriodStart,
      currentPeriodEnd: event.currentPeriodEnd,
      cancelAtPeriodEnd: event.cancelAtPeriodEnd,
      endedAt: event.endedAt,
      providerModifiedAt: event.modifiedAt,
    },
    resolver(now),
    now,
  );
  if (outcome === "applied")
    await repos.audit.record({
      actorUserId: null,
      action: "billing.subscription",
      targetType: "workspace",
      targetId: workspace.id,
      meta: { event: event.type, status: event.status, product: productKey },
      now,
    });
  await record(workspace.id, outcome);
  return accepted({ [outcome]: event.type });
}
