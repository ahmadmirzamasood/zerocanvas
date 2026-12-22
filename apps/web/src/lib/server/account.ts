import "server-only";
import type { WorkspaceContext } from "@zerocanvas/auth";
import { accountRepo, type Db, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import type { ProjectDocument } from "@zerocanvas/model";
import { type JobMessage, siteKey } from "@zerocanvas/protocol";
import { ApiFailure } from "./api";

/** What account deletion and export reach beyond D1; the route builds them from bindings. */
export type AccountDeps = {
  db: Db;
  /** Temporary link site records. */
  kv: { delete(key: string): Promise<void> };
  /** ProjectRoom, one per project. */
  rooms: {
    purge(projectId: string): Promise<void>;
    document(project: ExportProject, workspaceId: string): Promise<ProjectDocument | null>;
  };
  /** Revokes every MCP grant of this user in a workspace (and the tokens issued under them). */
  revokeMcp(workspaceId: string): Promise<void>;
  queue(job: JobMessage): Promise<void>;
  log?: (message: string, data: Record<string, unknown>) => void;
};

export type ExportProject = { id: string; framework: "nextjs" | "astro"; templateId: string };

/** Data exports per user and hour; each reads every project's document. */
export const EXPORTS_PER_HOUR = 5;

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Deletes the signed-in user's account (P10-5, SECURITY T12): the workspaces they own and all
 * that is in them, their sessions and sign-in methods. The order keeps a failure safe:
 *
 * 1. Checks that need nothing changed: the typed email, and no subscription that would renew.
 * 2. Revocations that are harmless on their own: MCP grants, temporary link records.
 * 3. The D1 rows, in one batch. From here the account is gone: sessions stop working, and
 *    rooms can no longer seed themselves for these projects.
 * 4. Durable Object state and R2 files. Purging rooms before step 3 could, on a failure, leave
 *    projects whose documents reset to their template. Failures are logged by id for the
 *    operator (runbook), and the R2 files go through the queue, which retries.
 */
export async function deleteAccount(
  ctx: WorkspaceContext,
  deps: AccountDeps,
  input: { confirm: string },
): Promise<{ workspaces: number; projects: number }> {
  if (!sameEmail(input.confirm, ctx.user.email))
    throw new ApiFailure(
      "CONFIRMATION_MISMATCH",
      "Type your email address exactly as shown to confirm.",
      400,
    );
  const log = deps.log ?? ((m, d) => console.info(m, d));
  const account = accountRepo(deps.db, ctx.user.id);
  const inventory = await account.inventory();
  if (inventory.renewing.length > 0)
    throw new ApiFailure(
      "SUBSCRIPTION_ACTIVE",
      "Cancel Pro in Settings → Billing first. Deleting your account doesn't stop the subscription by itself.",
      409,
    );

  for (const workspaceId of inventory.workspaceIds) await deps.revokeMcp(workspaceId);
  for (const host of inventory.tempLinkHosts) await deps.kv.delete(siteKey(host));

  await account.deleteUser(inventory.workspaceIds);

  // Each call is wrapped so that one throwing before it returns a promise (a binding that
  // fails at once) still counts as a failed purge instead of failing the whole request.
  const attempt = (purge: () => Promise<void>) => (async () => purge())();
  const purges = await Promise.allSettled(
    inventory.projectIds.map((id) => attempt(() => deps.rooms.purge(id))),
  );
  // "room:<id>", so the operator knows which state to delete (runbook).
  const failed = inventory.projectIds.flatMap((id, i) =>
    purges[i]?.status === "rejected" ? [`room:${id}`] : [],
  );
  const unqueued: string[] = [];
  for (const workspaceId of inventory.workspaceIds) {
    await attempt(() => deps.queue({ type: "purge", workspaceId })).catch(() =>
      unqueued.push(workspaceId),
    );
  }
  // Ids and counts only: no name, email or content.
  log("[account-delete]", {
    workspaces: inventory.workspaceIds.length,
    projects: inventory.projectIds.length,
    ...(failed.length ? { purgeFailed: failed } : {}),
    ...(unqueued.length ? { filesNotQueued: unqueued } : {}),
  });
  return { workspaces: inventory.workspaceIds.length, projects: inventory.projectIds.length };
}

/**
 * The account data export (P10-5): everything the user owns, as one JSON file, written a
 * project at a time so a large account doesn't sit in memory. No secrets: integration tokens,
 * password hashes and session tokens are left out. Images are listed with their details; the
 * files themselves stay downloadable from the Assets panel. It is not the runnable code export
 * (Pro), which compiles a project instead.
 */
export async function exportAccount(
  ctx: WorkspaceContext,
  deps: Pick<AccountDeps, "db" | "rooms">,
  now: Date = new Date(),
): Promise<ReadableStream<Uint8Array>> {
  const hour = now.toISOString().slice(0, 13);
  const allowed = await ctx.repos.usage.incrementWithinLimit(
    hour,
    "account_exports",
    1,
    EXPORTS_PER_HOUR,
  );
  if (allowed === null)
    throw new ApiFailure(
      "RATE_LIMITED",
      `You can download your data ${EXPORTS_PER_HOUR} times an hour. Try again later.`,
      429,
    );
  const workspaceIds = await accountRepo(deps.db, ctx.user.id).ownedWorkspaceIds();
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const write = (s: string) => writer.write(encoder.encode(s));

  void (async () => {
    try {
      await write(
        `{"format":"zerocanvas-account-export","version":1,"exportedAt":${JSON.stringify(now.toISOString())},"user":${JSON.stringify(
          {
            id: ctx.user.id,
            name: ctx.user.name,
            email: ctx.user.email,
            emailVerified: ctx.user.emailVerified === true,
          },
        )},"workspaces":[`,
      );
      for (const [wi, workspaceId] of workspaceIds.entries()) {
        const workspace = await workspacesRepo(deps.db).get(workspaceId);
        if (!workspace) continue;
        const repos = forWorkspace(deps.db, workspaceId);
        const [skills, integrations, usage, audit, active, trash] = await Promise.all([
          repos.skills.list(),
          repos.integrations.list(),
          repos.usage.list(),
          repos.audit.list(1000),
          repos.projects.list(),
          repos.projects.listTrash(now),
        ]);
        const head = {
          id: workspace.id,
          name: workspace.name,
          plan: workspace.planId,
          planExpiresAt: workspace.planExpiresAt,
          skills: skills.map((s) => ({
            name: s.name,
            description: s.description,
            body: s.body,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          })),
          // Tokens stay out: they are secrets, and useless outside ZeroCanvas anyway.
          integrations: integrations.map((i) => ({
            provider: i.provider,
            scopes: i.scopes,
            updatedAt: i.updatedAt,
          })),
          usage,
          auditLog: audit.map((a) => ({
            action: a.action,
            targetType: a.targetType,
            targetId: a.targetId,
            at: a.createdAt,
          })),
        };
        const headJson = JSON.stringify(head);
        await write(`${wi ? "," : ""}${headJson.slice(0, -1)},"projects":[`);
        for (const [pi, p] of [...active, ...trash].entries()) {
          const [document, revisions, comments, assets] = await Promise.all([
            deps.rooms
              .document(
                {
                  id: p.id,
                  framework: p.framework,
                  templateId: p.templateId ?? "blank",
                },
                workspaceId,
              )
              .catch(() => null),
            repos.revisions.list(p.id, 500),
            repos.comments.list(p.id),
            repos.assets.listForProject(p.id),
          ]);
          const project = {
            id: p.id,
            name: p.name,
            framework: p.framework,
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
            deletedAt: p.deletedAt,
            document,
            revisions: revisions.map((r) => ({
              id: r.id,
              summary: r.summary,
              authorKind: r.authorKind,
              createdAt: r.createdAt,
              name: r.name,
            })),
            comments,
            assets: assets.map((a) => ({
              id: a.id,
              name: a.name,
              mime: a.mime,
              bytes: a.bytes,
              width: a.width,
              height: a.height,
              createdAt: a.createdAt,
            })),
          };
          await write(`${pi ? "," : ""}${JSON.stringify(project)}`);
        }
        await write("]}");
      }
      await write("]}");
      await writer.close();
    } catch (e) {
      // The download is already under way, so the file ends cut short and won't parse.
      console.error("Account export failed", { error: e instanceof Error ? e.message : "unknown" });
      await writer.abort(e).catch(() => {});
    }
  })();
  return readable;
}
