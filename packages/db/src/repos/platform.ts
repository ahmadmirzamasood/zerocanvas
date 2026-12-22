import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { assets, builds, usage } from "../schema/index.ts";

/**
 * Totals across every workspace, for platform jobs only (spend alerts, P10-7). Nothing here
 * returns workspace content: counts, sums and workspace ids.
 */
export function platformStatsRepo(db: Db) {
  return {
    /** Sum of one usage metric over all workspaces for a period (e.g. `2026-12`). */
    async usageTotal(period: string, metric: string): Promise<number> {
      const [row] = await db
        .select({ n: sql<number>`coalesce(sum(${usage.count}), 0)` })
        .from(usage)
        .where(and(eq(usage.period, period), eq(usage.metric, metric)));
      return Number(row?.n ?? 0);
    },

    async buildsSince(since: Date): Promise<number> {
      const [row] = await db
        .select({ n: sql<number>`count(*)` })
        .from(builds)
        .where(gte(builds.createdAt, since));
      return Number(row?.n ?? 0);
    },

    /** Workspaces with the most builds since a time, most first. */
    async topBuilders(since: Date, limit = 5): Promise<{ workspaceId: string; builds: number }[]> {
      const n = sql<number>`count(*)`;
      const rows = await db
        .select({ workspaceId: builds.workspaceId, builds: n })
        .from(builds)
        .where(gte(builds.createdAt, since))
        .groupBy(builds.workspaceId)
        .orderBy(desc(n))
        .limit(limit);
      return rows.map((r) => ({ workspaceId: r.workspaceId, builds: Number(r.builds) }));
    },

    /** Bytes of stored assets (rows; the same file in two projects counts twice). */
    async assetBytes(): Promise<number> {
      const [row] = await db
        .select({ n: sql<number>`coalesce(sum(${assets.bytes}), 0)` })
        .from(assets);
      return Number(row?.n ?? 0);
    },

    /** One workspace's usage for a period and metric (for naming the top agent users). */
    async topUsage(
      period: string,
      metric: string,
      limit = 5,
    ): Promise<{ workspaceId: string; count: number }[]> {
      const rows = await db
        .select({ workspaceId: usage.workspaceId, count: usage.count })
        .from(usage)
        .where(and(eq(usage.period, period), eq(usage.metric, metric)))
        .orderBy(desc(usage.count))
        .limit(limit);
      return rows;
    },
  };
}
