import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { tempLinks } from "../schema/index.ts";
import { LIMIT_REACHED, type LimitReached } from "./projects.ts";

export type TempLink = typeof tempLinks.$inferSelect;

/** Temporary links of one workspace. Every statement filters on `workspaceId`. */
export function tempLinksRepo(db: Db, workspaceId: string) {
  const mine = (projectId: string) =>
    and(eq(tempLinks.workspaceId, workspaceId), eq(tempLinks.projectId, projectId));
  return {
    async get(projectId: string): Promise<TempLink | null> {
      const [row] = await db.select().from(tempLinks).where(mine(projectId)).limit(1);
      return row ?? null;
    },

    /**
     * Creates the project's link, or updates it and keeps its address, unless the workspace's
     * other projects already have `maxActive` links; checked in the same statement. The caller
     * has checked that the project is in this workspace.
     */
    async save(
      input: Pick<
        TempLink,
        "projectId" | "host" | "nextBuildId" | "passwordHash" | "reviewKey" | "badge" | "expiresAt"
      > & { now?: Date },
      maxActive: number,
    ): Promise<TempLink | LimitReached> {
      const now = (input.now ?? new Date()).getTime();
      const max = Number.isFinite(maxActive) ? maxActive : Number.MAX_SAFE_INTEGER;
      const result = await db.run(sql`
        insert into ${tempLinks} (project_id, workspace_id, host, next_build_id, password_hash, review_key, badge, expires_at, updated_at)
        select ${input.projectId}, ${workspaceId}, ${input.host}, ${input.nextBuildId}, ${input.passwordHash}, ${input.reviewKey},
          ${input.badge ? 1 : 0}, ${input.expiresAt.getTime()}, ${now}
        where (select count(*) from ${tempLinks} l where l.workspace_id = ${workspaceId}
          and l.project_id <> ${input.projectId} and l.expires_at > ${now}) < ${max}
        on conflict (project_id) do update set next_build_id = excluded.next_build_id,
          password_hash = excluded.password_hash, review_key = excluded.review_key, badge = excluded.badge,
          expires_at = excluded.expires_at, updated_at = excluded.updated_at
          where workspace_id = ${workspaceId}`);
      if (result.meta.changes !== 1) return LIMIT_REACHED;
      return (await this.get(input.projectId)) as TempLink;
    },

    /** The link at an address, for its visitors. */
    async byHost(host: string): Promise<TempLink | null> {
      const [row] = await db
        .select()
        .from(tempLinks)
        .where(and(eq(tempLinks.workspaceId, workspaceId), eq(tempLinks.host, host)))
        .limit(1);
      return row ?? null;
    },

    /** Approval is of the version that is online, so a new one clears it. */
    async approve(host: string, by: string, now = new Date()): Promise<void> {
      await db
        .update(tempLinks)
        .set({ approvedBy: by, approvedAt: now })
        .where(and(eq(tempLinks.workspaceId, workspaceId), eq(tempLinks.host, host)));
    },

    /** Puts a finished build live. Null when a newer build or a removed link made it obsolete. */
    async activate(buildId: string, now = new Date()): Promise<TempLink | null> {
      const [row] = await db
        .update(tempLinks)
        .set({ buildId, approvedBy: null, approvedAt: null, updatedAt: now })
        .where(and(eq(tempLinks.workspaceId, workspaceId), eq(tempLinks.nextBuildId, buildId)))
        .returning();
      return row ?? null;
    },

    async remove(projectId: string): Promise<TempLink | null> {
      const [row] = await db.delete(tempLinks).where(mine(projectId)).returning();
      return row ?? null;
    },
  };
}
