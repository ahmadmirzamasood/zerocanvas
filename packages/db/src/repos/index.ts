import type { Db } from "../client.ts";
import { type AccountInventory, accountRepo } from "./account.ts";
import { AGENT_RUN_LEASE_MS, agentRunsRepo } from "./agent-runs.ts";
import { assetsRepo } from "./assets.ts";
import { auditRepo } from "./audit.ts";
import { type AuthUser, authUsersRepo } from "./auth-users.ts";
import { billingRepo, trialUsed, webhookEventsRepo } from "./billing.ts";
import { buildsRepo } from "./builds.ts";
import { commentsRepo } from "./comments.ts";
import { integrationsRepo } from "./integrations.ts";
import { platformStatsRepo } from "./platform.ts";
import {
  type ExpiredProject,
  type ProjectPurgeInventory,
  projectPurgeRepo,
} from "./project-purge.ts";
import { projectsRepo } from "./projects.ts";
import { publishesRepo } from "./publishes.ts";
import { revisionsRepo } from "./revisions.ts";
import { skillsRepo } from "./skills.ts";
import { tempLinksRepo } from "./temp-links.ts";
import { usageRepo } from "./usage.ts";
import { workspacesRepo } from "./workspaces.ts";

export {
  ASSET_LIMIT_REACHED,
  type AssetRow,
  type NewAsset,
  type StorageUsage,
} from "./assets.ts";
export type { AuditEntry } from "./audit.ts";
export {
  type PlanResolver,
  type StoredPlan,
  type Subscription,
  type SubscriptionInput,
  TRIAL_USED,
  type Trial,
} from "./billing.ts";
export { BUILD_STALE_MS, BUILDS_BUSY, type Build } from "./builds.ts";
export type {
  CommentBreakpoint,
  CommentRow,
  CommentThread,
  CommentThreadRow,
  Member,
  NewThread,
} from "./comments.ts";
export type { IntegrationProvider, IntegrationRow } from "./integrations.ts";
export {
  LIMIT_REACHED,
  type LimitReached,
  type Project,
  RESTORE_WINDOW_MS,
} from "./projects.ts";
export { PUBLISH_BUSY, PUBLISH_LIMIT, type Publish, type PublishProvider } from "./publishes.ts";
export { NAMED_LIMIT_REACHED, type NewRevision, type Revision } from "./revisions.ts";
export { SKILL_LIMIT_REACHED, type SkillRow } from "./skills.ts";
export type { TempLink } from "./temp-links.ts";
export type { Membership, Workspace } from "./workspaces.ts";

/**
 * Repositories scoped to one workspace. The only way to reach workspace data: callers must
 * first resolve `workspaceId` from the session (membership check), then call this.
 */
export function forWorkspace(db: Db, workspaceId: string) {
  if (!workspaceId) throw new Error("forWorkspace: workspaceId is required");
  return {
    workspaceId,
    projects: projectsRepo(db, workspaceId),
    usage: usageRepo(db, workspaceId),
    audit: auditRepo(db, workspaceId),
    revisions: revisionsRepo(db, workspaceId),
    assets: assetsRepo(db, workspaceId),
    integrations: integrationsRepo(db, workspaceId),
    skills: skillsRepo(db, workspaceId),
    comments: commentsRepo(db, workspaceId),
    builds: buildsRepo(db, workspaceId),
    tempLinks: tempLinksRepo(db, workspaceId),
    publishes: publishesRepo(db, workspaceId),
    billing: billingRepo(db, workspaceId),
    agentRuns: agentRunsRepo(db, workspaceId),
  };
}

export { AGENT_RUN_LEASE_MS };
export type WorkspaceRepos = ReturnType<typeof forWorkspace>;

export {
  type AccountInventory,
  type AuthUser,
  accountRepo,
  authUsersRepo,
  type ExpiredProject,
  type ProjectPurgeInventory,
  platformStatsRepo,
  projectPurgeRepo,
  trialUsed,
  webhookEventsRepo,
  workspacesRepo,
};
