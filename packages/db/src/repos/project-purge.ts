import { and, asc, eq, gt, isNotNull, lt, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { builds, projects, tempLinks, workspaceMembers } from "../schema/index.ts";

/** A soft-deleted project past its restore window. */
export type ExpiredProject = { id: string; workspaceId: string };

/** What lives outside D1 for one project, gathered before its rows go. */
export type ProjectPurgeInventory = {
  /** Builds, whose sites live in R2 under `ws/<workspace>/builds/<id>/`. */
  buildIds: string[];
  /** The temporary link subdomain, whose site record lives in KV. */
  tempLinkHost: string | null;
  /** Everyone who may have an AgentSession on it (`<projectId>:<userId>`). */
  userIds: string[];
};

/**
 * The purge of soft-deleted projects (P10-8). It reaches across workspaces, so only the daily
 * job uses it; every statement names the project and its workspace. `cutoff` is the oldest
 * deletion time still restorable (now minus `RESTORE_WINDOW_MS`).
 */
export function projectPurgeRepo(db: Db) {
  const project = (p: ExpiredProject) =>
    and(eq(projects.id, p.id), eq(projects.workspaceId, p.workspaceId));

  return {
    /**
     * Projects deleted before `cutoff`, a page at a time in id order (`after` = the last id
     * seen). A project whose purge failed part-way is still here, so the next run finishes it.
     */
    async expired(cutoff: Date, after: string | null, limit = 50): Promise<ExpiredProject[]> {
      return db
        .select({ id: projects.id, workspaceId: projects.workspaceId })
        .from(projects)
        .where(and(lt(projects.deletedAt, cutoff), after ? gt(projects.id, after) : undefined))
        .orderBy(asc(projects.id))
        .limit(limit);
    },

    /**
     * Marks the project as being purged, in one statement, if it is still deleted and past
     * `cutoff`. False when a restore got there first. Restore refuses a marked project, so
     * exactly one of the two wins.
     */
    async claim(p: ExpiredProject, cutoff: Date, now = new Date()): Promise<boolean> {
      const rows = await db
        .update(projects)
        .set({ purgeStartedAt: sql`coalesce(${projects.purgeStartedAt}, ${now.getTime()})` })
        .where(and(project(p), lt(projects.deletedAt, cutoff)))
        .returning({ id: projects.id });
      return rows.length === 1;
    },

    async inventory(p: ExpiredProject): Promise<ProjectPurgeInventory> {
      const [buildRows, linkRows, memberRows, projectRows] = await Promise.all([
        db
          .select({ id: builds.id })
          .from(builds)
          .where(and(eq(builds.workspaceId, p.workspaceId), eq(builds.projectId, p.id))),
        db
          .select({ host: tempLinks.host })
          .from(tempLinks)
          .where(and(eq(tempLinks.workspaceId, p.workspaceId), eq(tempLinks.projectId, p.id))),
        db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.workspaceId, p.workspaceId)),
        db.select({ createdBy: projects.createdBy }).from(projects).where(project(p)),
      ]);
      const creator = projectRows[0]?.createdBy;
      return {
        buildIds: buildRows.map((b) => b.id),
        tempLinkHost: linkRows[0]?.host ?? null,
        userIds: [...new Set([...memberRows.map((m) => m.userId), ...(creator ? [creator] : [])])],
      };
    },

    /**
     * Deletes the project row of a claimed project; revisions, assets, comment threads and
     * their comments, builds, the temporary link and publish records cascade. Asset rows go,
     * but their R2 objects are shared within the workspace and stay. Last step of a purge.
     */
    async remove(p: ExpiredProject): Promise<boolean> {
      const rows = await db
        .delete(projects)
        .where(and(project(p), isNotNull(projects.purgeStartedAt)))
        .returning({ id: projects.id });
      return rows.length === 1;
    },
  };
}
