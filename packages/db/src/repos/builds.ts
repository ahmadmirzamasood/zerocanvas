import { and, eq, lt, or, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { uuidv7 } from "../ids.ts";
import { builds } from "../schema/index.ts";

export type Build = typeof builds.$inferSelect;

export const BUILDS_BUSY = { busy: true } as const;

/** A build that hasn't finished after this long is dead: its worker went away. */
export const BUILD_STALE_MS = 15 * 60_000;

/** Builds of one workspace. Every statement filters on `workspaceId`. */
export function buildsRepo(db: Db, workspaceId: string) {
  const mine = (id: string) => and(eq(builds.workspaceId, workspaceId), eq(builds.id, id));
  return {
    async get(id: string): Promise<Build | null> {
      const [row] = await db.select().from(builds).where(mine(id)).limit(1);
      return row ?? null;
    },

    /**
     * Queues a build unless the workspace already has `maxActive` unfinished ones, checked in
     * the same statement. The caller has checked that the project is in this workspace.
     */
    async create(
      input: { projectId: string; revisionId: string; createdBy: string; now?: Date },
      maxActive: number,
    ): Promise<Build | typeof BUILDS_BUSY> {
      const now = input.now ?? new Date();
      const id = uuidv7(now.getTime());
      const alive = now.getTime() - BUILD_STALE_MS;
      const result = await db.run(sql`
        insert into ${builds} (id, workspace_id, project_id, revision_id, status, created_by, created_at)
        select ${id}, ${workspaceId}, ${input.projectId}, ${input.revisionId}, 'queued', ${input.createdBy}, ${now.getTime()}
        where (select count(*) from ${builds} b where b.workspace_id = ${workspaceId}
          and b.status in ('queued', 'building') and b.created_at > ${alive}) < ${maxActive}`);
      if (result.meta.changes !== 1) return BUILDS_BUSY;
      return (await this.get(id)) as Build;
    },

    /**
     * Takes a queued build, or one whose worker went away. Null when it is already being built
     * or is finished, so a queue message delivered twice builds once.
     */
    async claim(id: string, now = new Date()): Promise<Build | null> {
      const [row] = await db
        .update(builds)
        .set({ status: "building", startedAt: now })
        .where(
          and(
            mine(id),
            or(
              eq(builds.status, "queued"),
              and(
                eq(builds.status, "building"),
                lt(builds.startedAt, new Date(now.getTime() - BUILD_STALE_MS)),
              ),
            ),
          ),
        )
        .returning();
      return row ?? null;
    },

    /** Puts a claimed build back in the queue after a failure on our side. */
    async release(id: string): Promise<void> {
      await db
        .update(builds)
        .set({ status: "queued", startedAt: null })
        .where(and(mine(id), eq(builds.status, "building")));
    },

    async finish(
      id: string,
      result: { files: number; bytes: number } | { error: string },
      now = new Date(),
    ): Promise<Build | null> {
      const [row] = await db
        .update(builds)
        .set({
          finishedAt: now,
          ...("error" in result
            ? { status: "failed" as const, error: result.error }
            : { status: "ready" as const, error: null, ...result }),
        })
        .where(and(mine(id), or(eq(builds.status, "building"), eq(builds.status, "queued"))))
        .returning();
      return row ?? null;
    },
  };
}
