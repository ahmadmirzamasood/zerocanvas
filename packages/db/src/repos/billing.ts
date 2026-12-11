import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { subscriptions, trials, webhookEvents, workspaces } from "../schema/index.ts";

export type Subscription = typeof subscriptions.$inferSelect;
export type Trial = typeof trials.$inferSelect;

/** The plan columns on `workspaces`; computed by `@zerocanvas/billing`'s `resolvePlan`. */
export type StoredPlan = { planId: string; planExpiresAt: Date | null };
/** Turns what is stored into the plan to write. Passed in so this package needs no billing rules. */
export type PlanResolver = (input: {
  subscription: Subscription | null;
  trialEndsAt: Date | null;
}) => StoredPlan;

export type SubscriptionInput = Omit<Subscription, "workspaceId" | "updatedAt">;

export const TRIAL_USED = { trialUsed: true } as const;

/** One workspace's subscription, trial and stored plan (P10-1). */
export function billingRepo(db: Db, workspaceId: string) {
  async function subscription(): Promise<Subscription | null> {
    const [row] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1);
    return row ?? null;
  }

  async function trial(): Promise<Trial | null> {
    const [row] = await db
      .select()
      .from(trials)
      .where(eq(trials.workspaceId, workspaceId))
      .orderBy(desc(trials.startedAt))
      .limit(1);
    return row ?? null;
  }

  const writePlan = (plan: StoredPlan, only?: SQL) =>
    db
      .update(workspaces)
      .set({ planId: plan.planId, planExpiresAt: plan.planExpiresAt })
      .where(and(eq(workspaces.id, workspaceId), only));

  return {
    subscription,
    trial,

    /**
     * Stores a subscription event unless a newer one is already stored (events can arrive out
     * of order), and the plan it gives, in one batch. Applying the same event twice changes
     * nothing, so a redelivery is harmless.
     */
    async applySubscription(
      input: SubscriptionInput,
      resolve: PlanResolver,
      now: Date = new Date(),
    ): Promise<"applied" | "stale"> {
      const current = await subscription();
      if (current && current.providerModifiedAt.getTime() > input.providerModifiedAt.getTime())
        return "stale";
      const next: Subscription = { ...input, workspaceId, updatedAt: now };
      const t = await trial();
      const plan = resolve({ subscription: next, trialEndsAt: t?.endsAt ?? null });
      // Another delivery may have stored a newer event since the read above: then the upsert
      // does nothing, and neither must the plan.
      const stored = sql`exists (select 1 from ${subscriptions} where ${subscriptions.workspaceId} = ${workspaceId} and ${subscriptions.providerModifiedAt} = ${input.providerModifiedAt.getTime()})`;
      await db.batch([
        db
          .insert(subscriptions)
          .values(next)
          .onConflictDoUpdate({
            target: subscriptions.workspaceId,
            set: { ...input, updatedAt: now },
            setWhere: sql`${subscriptions.providerModifiedAt} <= ${input.providerModifiedAt.getTime()}`,
          }),
        writePlan(plan, stored),
      ]);
      return "applied";
    },

    /**
     * Starts the trial unless this email already had one (one row per email hash, decided by
     * the insert itself, so two tabs can't both start one).
     */
    async startTrial(
      input: { emailHash: string; userId: string; startedAt: Date; endsAt: Date },
      resolve: PlanResolver,
    ): Promise<Trial | typeof TRIAL_USED> {
      const [row] = await db
        .insert(trials)
        .values({ ...input, workspaceId })
        .onConflictDoNothing()
        .returning();
      if (!row) return TRIAL_USED;
      await writePlan(resolve({ subscription: await subscription(), trialEndsAt: row.endsAt }));
      return row;
    },

    /** Recomputes the stored plan from the stored subscription and trial. */
    async refreshPlan(resolve: PlanResolver): Promise<StoredPlan> {
      const [s, t] = await Promise.all([subscription(), trial()]);
      const plan = resolve({ subscription: s, trialEndsAt: t?.endsAt ?? null });
      await writePlan(plan);
      return plan;
    },
  };
}

/** Whether an email hash has used its trial, before any workspace is involved. */
export async function trialUsed(db: Db, emailHash: string): Promise<boolean> {
  const [row] = await db
    .select({ id: trials.emailHash })
    .from(trials)
    .where(eq(trials.emailHash, emailHash))
    .limit(1);
  return Boolean(row);
}

/**
 * Webhook deliveries already handled (platform table: the event names its own workspace).
 * Handlers are idempotent anyway; this records what happened and short-circuits redeliveries.
 */
export function webhookEventsRepo(db: Db) {
  return {
    async seen(id: string): Promise<boolean> {
      const [row] = await db
        .select({ id: webhookEvents.id })
        .from(webhookEvents)
        .where(eq(webhookEvents.id, id))
        .limit(1);
      return Boolean(row);
    },

    async record(input: {
      id: string;
      provider: string;
      type: string;
      workspaceId: string | null;
      outcome: "applied" | "ignored" | "stale";
      receivedAt: Date;
    }): Promise<void> {
      await db.insert(webhookEvents).values(input).onConflictDoNothing();
    },

    async count(provider: string, type?: string): Promise<number> {
      const [row] = await db
        .select({ n: sql<number>`count(*)` })
        .from(webhookEvents)
        .where(
          type
            ? and(eq(webhookEvents.provider, provider), eq(webhookEvents.type, type))
            : eq(webhookEvents.provider, provider),
        );
      return row?.n ?? 0;
    },
  };
}
