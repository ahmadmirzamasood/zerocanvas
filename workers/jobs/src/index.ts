/** Queue consumer (builds now; publish and exports in P9) and scheduled jobs. */
import { createDb, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { redactLogs } from "@zerocanvas/protocol";
// Loro compiles its WASM when it loads, which Workers only allow at startup; build.ts loads later.
import "loro-crdt";
import { compactHistory } from "./history.ts";
import { goLive } from "./live.ts";
import { type ProjectPurgeDeps, purgeDeletedProjects } from "./project-purge.ts";
import { purgeWorkspaceFiles } from "./purge.ts";
import { handleMessage, type Jobs } from "./queue.ts";
import { resealIntegrations } from "./reseal.ts";
import { type SpendEnv, watchSpend } from "./spend.ts";

redactLogs();

const workerName = "zerocanvas-jobs" as const;

type Purgeable = { getByName(name: string): { purge(): Promise<void> } };

/** The project purge reaches the other workers' Durable Objects through RPC (`purge()`). */
const projectPurgeDeps = (env: Env): ProjectPurgeDeps => {
  const rooms = env.PROJECT_ROOM as unknown as Purgeable;
  const sessions = env.AGENT_SESSION as unknown as Purgeable;
  return {
    db: createDb(env.DB),
    files: env.FILES,
    kv: { delete: (key) => env.CONFIG.delete(key) },
    rooms: { purge: (projectId) => rooms.getByName(projectId).purge() },
    sessions: { purge: (name) => sessions.getByName(name).purge() },
  };
};

const jobs = (env: Env): Jobs => ({
  async run(job) {
    if (job.type === "purge") {
      const db = createDb(env.DB);
      const result = await purgeWorkspaceFiles(
        env.FILES,
        async (id) => (await workspacesRepo(db).get(id)) !== null,
        job.workspaceId,
      );
      // Ids only: the workspace is gone, and there is nothing else to say about it.
      console.info("Workspace files purged", { workspaceId: job.workspaceId, ...result });
      return;
    }
    const [{ runBuild }, { runPublish }, { buildDeps, publishDeps }] = await Promise.all([
      import("./build.ts"),
      import("./publish.ts"),
      import("./build-deps.ts"),
    ]);
    if (job.type === "publish") return runPublish(publishDeps(env, job.workspaceId), job.runId);
    const deps = buildDeps(env, job.workspaceId);
    await runBuild(deps, job.buildId);
    await goLive(deps.repos, env.CONFIG, job.buildId);
  },
  async giveUp(job) {
    if (job.type === "purge") {
      // The queue retried and failed: an operator deletes the prefix by hand (runbook).
      console.error("[purge-failed] Workspace files not deleted", { workspaceId: job.workspaceId });
      return;
    }
    const { builds, publishes } = forWorkspace(createDb(env.DB), job.workspaceId);
    if (job.type === "publish") await publishes.finish(job.runId, { error: "UNAVAILABLE" });
    else await builds.finish(job.buildId, { error: "UNAVAILABLE" });
  },
});

export default {
  async fetch(request, env): Promise<Response> {
    // Local only: queues don't cross `wrangler dev` processes, so the web app posts jobs here.
    if (
      env.ZEROCANVAS_ENV === "local" &&
      request.method === "POST" &&
      new URL(request.url).pathname === "/dev/jobs"
    ) {
      await env.JOBS.send(await request.json());
      return Response.json({ ok: true });
    }
    return Response.json({ worker: workerName, ok: true });
  },
  async queue(batch, env): Promise<void> {
    await Promise.all(batch.messages.map((m) => handleMessage(m, jobs(env))));
  },
  /**
   * Daily: history retention by plan (P8-3), the purge of projects deleted over 30 days ago
   * (P10-8), spend watch (P10-7) and key rotation (P9-6).
   */
  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(
      compactHistory(createDb(env.DB), env.FILES).then((r) => console.info("History retention", r)),
    );
    ctx.waitUntil(
      purgeDeletedProjects(projectPurgeDeps(env)).then((r) =>
        console.info("Deleted projects purged", { ...r, failed: r.failed.length }),
      ),
    );
    ctx.waitUntil(
      watchSpend(createDb(env.DB), env.CONFIG, env as Env & SpendEnv).then((r) =>
        console.info("Spend watch", { alerts: r.alerts.length, emailed: r.emailed }),
      ),
    );
    const { INTEGRATIONS_KEY } = env as Env & { INTEGRATIONS_KEY?: string };
    if (INTEGRATIONS_KEY)
      ctx.waitUntil(
        resealIntegrations(createDb(env.DB), INTEGRATIONS_KEY).then((r) =>
          console.info("Integration keys", r),
        ),
      );
  },
} satisfies ExportedHandler<Env>;
