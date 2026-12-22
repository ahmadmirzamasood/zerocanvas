import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { usage } from "../schema/index.ts";

/** Usage counters for one workspace. `period` is e.g. `2026-11` (monthly) or `all`. */
export function usageRepo(db: Db, workspaceId: string) {
  return {
    /** Every counter of the workspace, for the account data export (P10-5). */
    async list(): Promise<{ period: string; metric: string; count: number }[]> {
      return db
        .select({ period: usage.period, metric: usage.metric, count: usage.count })
        .from(usage)
        .where(eq(usage.workspaceId, workspaceId))
        .orderBy(usage.period, usage.metric);
    },

    async get(period: string, metric: string): Promise<number> {
      const rows = await db
        .select({ count: usage.count })
        .from(usage)
        .where(
          and(
            eq(usage.workspaceId, workspaceId),
            eq(usage.period, period),
            eq(usage.metric, metric),
          ),
        )
        .limit(1);
      return rows[0]?.count ?? 0;
    },

    /** Atomic upsert-increment; returns the new count. */
    async increment(period: string, metric: string, by = 1): Promise<number> {
      const rows = await db
        .insert(usage)
        .values({ workspaceId, period, metric, count: by })
        .onConflictDoUpdate({
          target: [usage.workspaceId, usage.period, usage.metric],
          set: { count: sql`${usage.count} + ${by}` },
        })
        .returning({ count: usage.count });
      return rows[0]?.count ?? by;
    },

    /**
     * Adds `by` unless the result would pass `max`; returns the new count, or null when it
     * would. Check and write are one statement, so concurrent callers can't overshoot.
     */
    async incrementWithinLimit(
      period: string,
      metric: string,
      by: number,
      max: number,
    ): Promise<number | null> {
      if (!Number.isFinite(max)) return this.increment(period, metric, by);
      if (by > max) return null;
      const rows = await db
        .insert(usage)
        .values({ workspaceId, period, metric, count: by })
        .onConflictDoUpdate({
          target: [usage.workspaceId, usage.period, usage.metric],
          set: { count: sql`${usage.count} + ${by}` },
          setWhere: sql`${usage.count} + ${by} <= ${max}`,
        })
        .returning({ count: usage.count });
      return rows[0]?.count ?? null;
    },
  };
}
