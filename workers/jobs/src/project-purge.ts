import { type Db, type ExpiredProject, projectPurgeRepo, RESTORE_WINDOW_MS } from "@zerocanvas/db";
import { siteKey } from "@zerocanvas/protocol";
import { deletePrefix, type PurgeBucket } from "./purge.ts";

/** What the purge reaches beyond D1; the scheduled handler builds these from bindings. */
export type ProjectPurgeDeps = {
  db: Db;
  files: PurgeBucket;
  /** Temporary link site records. */
  kv: { delete(key: string): Promise<void> };
  /** ProjectRoom, one per project: `purge()` closes its sockets and deletes its storage. */
  rooms: { purge(projectId: string): Promise<void> };
  /** AgentSession, one per project and person (`<projectId>:<userId>`). */
  sessions: { purge(name: string): Promise<void> };
  log?: (message: string, data: Record<string, unknown>) => void;
};

export type ProjectPurgeResult = {
  purged: number;
  /** Restored after the job listed them, before it claimed them. */
  skipped: number;
  /** Claimed but not finished; the next run picks them up again. */
  failed: string[];
};

/**
 * Purges soft-deleted projects whose 30-day restore window has passed (P10-8). Daily, from
 * the jobs cron. For each project, in this order:
 *
 * 1. Claim it in D1 (one statement). From here restore refuses it; if a restore landed
 *    first, the project is live again and is skipped whole.
 * 2. The temporary link site record in KV, so visitors stop being served a deleted project.
 * 3. ProjectRoom storage and every AgentSession on it.
 * 4. Its own R2 files: `projects/<id>/` (snapshots) and `builds/<buildId>/` per build. Assets
 *    are content-addressed per workspace and may be shared with other projects, so they stay.
 * 5. The project row, last; its other rows cascade.
 *
 * Every step is safe to repeat, and the row (with its claim) stays until the end, so a run
 * that fails part-way leaves the project listed for the next run to finish. Pages are in id
 * order, and a run stops after `maxProjects` so it stays within the cron's time.
 */
export async function purgeDeletedProjects(
  deps: ProjectPurgeDeps,
  now = new Date(),
  options: { pageSize?: number; maxProjects?: number } = {},
): Promise<ProjectPurgeResult> {
  const { pageSize = 50, maxProjects = 500 } = options;
  const log = deps.log ?? ((m, d) => console.error(m, d));
  const repo = projectPurgeRepo(deps.db);
  const cutoff = new Date(now.getTime() - RESTORE_WINDOW_MS);
  const result: ProjectPurgeResult = { purged: 0, skipped: 0, failed: [] };
  let seen = 0;
  let after: string | null = null;
  while (seen < maxProjects) {
    const page = await repo.expired(cutoff, after, Math.min(pageSize, maxProjects - seen));
    if (page.length === 0) break;
    for (const project of page) {
      seen++;
      try {
        if (await purgeProject(deps, project, cutoff, now)) result.purged++;
        else result.skipped++;
      } catch (error) {
        result.failed.push(project.id);
        // Ids only. The project stays claimed and listed, so tomorrow's run retries it.
        log("[project-purge-failed]", {
          projectId: project.id,
          workspaceId: project.workspaceId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    after = page.at(-1)?.id ?? null;
  }
  return result;
}

async function purgeProject(
  deps: ProjectPurgeDeps,
  project: ExpiredProject,
  cutoff: Date,
  now: Date,
): Promise<boolean> {
  const repo = projectPurgeRepo(deps.db);
  if (!(await repo.claim(project, cutoff, now))) return false;
  const inventory = await repo.inventory(project);
  if (inventory.tempLinkHost) await deps.kv.delete(siteKey(inventory.tempLinkHost));
  await deps.rooms.purge(project.id);
  for (const userId of inventory.userIds) await deps.sessions.purge(`${project.id}:${userId}`);
  const ws = `ws/${project.workspaceId}/`;
  await deletePrefix(deps.files, `${ws}projects/${project.id}/`);
  for (const buildId of inventory.buildIds)
    await deletePrefix(deps.files, `${ws}builds/${buildId}/`);
  await repo.remove(project);
  return true;
}
