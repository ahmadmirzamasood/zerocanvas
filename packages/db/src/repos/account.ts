import { eq, inArray } from "drizzle-orm";
import type { Db } from "../client.ts";
import {
  projects,
  subscriptions,
  tempLinks,
  users,
  webhookEvents,
  workspaces,
} from "../schema/index.ts";

/** What lives outside D1 for a user's workspaces, gathered before the rows go (SECURITY T12). */
export type AccountInventory = {
  workspaceIds: string[];
  /** Every project, soft-deleted ones included: each has a ProjectRoom. */
  projectIds: string[];
  /** Temporary link subdomains, whose site records live in KV. */
  tempLinkHosts: string[];
  /** Subscriptions that would still renew. */
  renewing: { workspaceId: string; status: string }[];
};

/** Statuses a payments provider still charges (or may charge) for. */
const RENEWING = new Set(["active", "trialing", "past_due", "incomplete", "unpaid"]);

/**
 * Account deletion and export (P10-5), keyed by the signed-in user. The user owns their
 * workspaces (`owner_user_id`), so this is the one place that reaches across all of them; it
 * finds them by owner and never takes a workspace id from the caller.
 */
export function accountRepo(db: Db, userId: string) {
  if (!userId) throw new Error("accountRepo: userId is required");

  async function ownedWorkspaceIds(): Promise<string[]> {
    const rows = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerUserId, userId));
    return rows.map((r) => r.id);
  }

  return {
    ownedWorkspaceIds,

    async inventory(): Promise<AccountInventory> {
      const workspaceIds = await ownedWorkspaceIds();
      if (workspaceIds.length === 0)
        return { workspaceIds, projectIds: [], tempLinkHosts: [], renewing: [] };
      const [projectRows, linkRows, subRows] = await Promise.all([
        db
          .select({ id: projects.id })
          .from(projects)
          .where(inArray(projects.workspaceId, workspaceIds)),
        db
          .select({ host: tempLinks.host })
          .from(tempLinks)
          .where(inArray(tempLinks.workspaceId, workspaceIds)),
        db
          .select({
            workspaceId: subscriptions.workspaceId,
            status: subscriptions.status,
            cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
            endedAt: subscriptions.endedAt,
          })
          .from(subscriptions)
          .where(inArray(subscriptions.workspaceId, workspaceIds)),
      ]);
      return {
        workspaceIds,
        projectIds: projectRows.map((r) => r.id),
        tempLinkHosts: linkRows.map((r) => r.host),
        renewing: subRows
          .filter((s) => RENEWING.has(s.status) && !s.cancelAtPeriodEnd && !s.endedAt)
          .map(({ workspaceId, status }) => ({ workspaceId, status })),
      };
    },

    /**
     * Deletes the user and everything in the workspaces they own, in one batch. Foreign keys
     * cascade from `users` (sessions, accounts, memberships, owned workspaces) and from
     * `workspaces` (projects, revisions, assets, comments, skills, integrations, usage, audit
     * log, builds, links, subscriptions, top-ups); authorship columns in other workspaces are
     * set null. Webhook receipts keep their event id (so a redelivery stays a no-op) but lose
     * the workspace id. The trial's email hash stays, so a re-created account gets no second
     * trial; it holds no address.
     */
    async deleteUser(workspaceIds: string[]): Promise<void> {
      const user = db.delete(users).where(eq(users.id, userId));
      if (workspaceIds.length === 0) {
        await db.batch([user]);
        return;
      }
      await db.batch([
        db
          .update(webhookEvents)
          .set({ workspaceId: null })
          .where(inArray(webhookEvents.workspaceId, workspaceIds)),
        db.delete(workspaces).where(inArray(workspaces.id, workspaceIds)),
        user,
      ]);
    },
  };
}
