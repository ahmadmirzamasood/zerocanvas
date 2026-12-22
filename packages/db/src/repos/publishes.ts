import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { uuidv7 } from "../ids.ts";
import { projects, publishes } from "../schema/index.ts";
import { BUILD_STALE_MS } from "./builds.ts";

export type Publish = typeof publishes.$inferSelect;
export type PublishProvider = Publish["provider"];

export const PUBLISH_BUSY = { busy: true } as const;
export const PUBLISH_LIMIT = { limitReached: true } as const;

/** Where one workspace's projects are published. Every statement filters on `workspaceId`. */
export function publishesRepo(db: Db, workspaceId: string) {
  const run = (runId: string) =>
    and(eq(publishes.workspaceId, workspaceId), eq(publishes.runId, runId));
  const running = inArray(publishes.status, ["queued", "working"]);
  const dead = (now: Date) => lt(publishes.updatedAt, new Date(now.getTime() - BUILD_STALE_MS));
  return {
    async get(projectId: string, provider: PublishProvider): Promise<Publish | null> {
      const [row] = await db
        .select()
        .from(publishes)
        .where(
          and(
            eq(publishes.workspaceId, workspaceId),
            eq(publishes.projectId, projectId),
            eq(publishes.provider, provider),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    /** A run whose worker went away. */
    isDead: (p: Publish, now = Date.now()): boolean =>
      (p.status === "queued" || p.status === "working") &&
      p.updatedAt.getTime() < now - BUILD_STALE_MS,

    /**
     * Queues a run, unless the project's last one is still going or `maxProjects` others already
     * publish to this service. The caller has checked that the project is in this workspace.
     */
    async start(
      input: Pick<
        Publish,
        "projectId" | "provider" | "target" | "last" | "revisionId" | "acceptedHead" | "createdBy"
      >,
      maxProjects = Number.POSITIVE_INFINITY,
      now = new Date(),
    ): Promise<Publish | typeof PUBLISH_BUSY | typeof PUBLISH_LIMIT> {
      const runId = uuidv7(now.getTime());
      const max = Number.isFinite(maxProjects) ? maxProjects : Number.MAX_SAFE_INTEGER;
      const alive = now.getTime() - BUILD_STALE_MS;
      const result = await db.run(sql`
        insert into ${publishes} (project_id, provider, workspace_id, target, last, run_id, revision_id, status, accepted_head, created_by, updated_at)
        select ${input.projectId}, ${input.provider}, ${workspaceId}, ${JSON.stringify(input.target)},
          ${input.last && JSON.stringify(input.last)}, ${runId}, ${input.revisionId}, 'queued',
          ${input.acceptedHead}, ${input.createdBy}, ${now.getTime()}
        where (select count(*) from ${publishes} p
          join ${projects} on ${projects.id} = p.project_id and ${projects.deletedAt} is null
          where p.workspace_id = ${workspaceId}
          and p.provider = ${input.provider} and p.project_id <> ${input.projectId}
          and (p.last is not null or (p.status in ('queued', 'working') and p.updated_at > ${alive}))) < ${max}
        on conflict (project_id, provider) do update set target = excluded.target, last = excluded.last,
          run_id = excluded.run_id, revision_id = excluded.revision_id, status = 'queued', error = null,
          moved_to = null, accepted_head = excluded.accepted_head, created_by = excluded.created_by,
          updated_at = excluded.updated_at
          where workspace_id = ${workspaceId}
            and (status not in ('queued', 'working') or updated_at <= ${alive})`);
      const row = await this.get(input.projectId, input.provider);
      if (result.meta.changes === 1 && row) return row;
      return row && ["queued", "working"].includes(row.status) && !this.isDead(row, now.getTime())
        ? PUBLISH_BUSY
        : PUBLISH_LIMIT;
    },

    /** Takes a queued run, so a message delivered twice publishes once. */
    async claim(runId: string, now = new Date()): Promise<Publish | null> {
      const [row] = await db
        .update(publishes)
        .set({ status: "working", updatedAt: now })
        .where(
          and(
            run(runId),
            or(eq(publishes.status, "queued"), and(eq(publishes.status, "working"), dead(now))),
          ),
        )
        .returning();
      return row ?? null;
    },

    /** Puts a claimed run back in the queue after a failure on our side. */
    async release(runId: string): Promise<void> {
      await db
        .update(publishes)
        .set({ status: "queued" })
        .where(and(run(runId), eq(publishes.status, "working")));
    },

    async finish(
      runId: string,
      result: { last: Record<string, unknown> } | { error: string; movedTo?: string },
      now = new Date(),
    ): Promise<void> {
      await db
        .update(publishes)
        .set({
          ...("error" in result
            ? { status: "failed" as const, error: result.error, movedTo: result.movedTo ?? null }
            : { status: "done" as const, last: result.last }),
          updatedAt: now,
        })
        .where(and(run(runId), running));
    },
  };
}
