import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";

export const FRAMEWORKS = ["nextjs", "astro"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

export const MEMBER_ROLES = ["owner", "editor"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** A user's own workspace, created on signup. Teams are Later. */
  personal: integer("personal", { mode: "boolean" }).notNull().default(false),
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  /**
   * The plan, kept in step with `subscriptions` and `trials` by `billing.apply*` (P10-1).
   * Pro lapses on its own at `plan_expires_at`, so a lost webhook can't leave Pro on forever.
   */
  planId: text("plan_id").notNull().default("free"),
  planExpiresAt: integer("plan_expires_at", { mode: "timestamp_ms" }),
});

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: MEMBER_ROLES }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("workspace_members_user_id_idx").on(t.userId),
  ],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    framework: text("framework", { enum: FRAMEWORKS }).notNull(),
    templateId: text("template_id").notNull(),
    /** R2 key of the dashboard thumbnail; null until thumbnails are rendered. */
    thumbnail: text("thumbnail"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    /** Soft delete: restorable for 30 days, then purged. */
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /**
     * Set when the purge job (P10-8) claims an expired project, and never cleared: from then
     * on restore refuses it, so a restore racing the purge can't bring back a half-purged
     * project. The row goes last, so a failed run leaves it here for the next one to finish.
     */
    purgeStartedAt: integer("purge_started_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("projects_workspace_id_idx").on(t.workspaceId, t.deletedAt),
    // The daily purge looks for expired deletions across every workspace.
    index("projects_deleted_at_idx").on(t.deletedAt),
  ],
);

/** Usage counters per workspace, billing period (e.g. `2026-11` or `all`) and metric. */
export const usage = sqliteTable(
  "usage",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    period: text("period").notNull(),
    metric: text("metric").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.period, t.metric] })],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    /** Small JSON object; never tokens, prompts or code. */
    meta: text("meta", { mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (t) => [index("audit_log_workspace_id_idx").on(t.workspaceId, t.createdAt)],
);

/**
 * Document revisions (ARCHITECTURE §7): a Loro version of a project's document plus who changed
 * it. ProjectRoom records one per compaction, grouping the changes since the previous one.
 */
export const revisions = sqliteTable(
  "revisions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Loro frontiers (`[{ peer, counter }]`) to check the document out at this revision. */
    frontiers: text("frontiers", { mode: "json" })
      .notNull()
      .$type<{ peer: string; counter: number }[]>(),
    /** R2 key of the snapshot taken with this revision, relative to the workspace prefix. */
    snapshotKey: text("snapshot_key"),
    authorKind: text("author_kind", { enum: ["user", "agent"] }).notNull(),
    /** User ids whose transactions this revision groups. */
    authorIds: text("author_ids", { mode: "json" }).notNull().$type<string[]>(),
    changeCount: integer("change_count").notNull(),
    summary: text("summary"),
    /** A named version ("v1 sent to client", P8-3); kept by retention within the plan. */
    name: text("name"),
    /** Who named it (no foreign key: SQLite can't add one with ON DELETE in ALTER TABLE). */
    namedBy: text("named_by"),
    namedAt: integer("named_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("revisions_project_id_idx").on(t.projectId, t.createdAt)],
);

/**
 * Uploaded files (PRD F14, SECURITY "Uploads"). One row per project that uses a file; the R2
 * object (`ws/<workspaceId>/<r2Key>`, content-addressed by sha256) is shared by rows with the
 * same key. The row id is the asset id in the project's document.
 */
export const assets = sqliteTable(
  "assets",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** `assets/<sha256>.<ext>`, relative to the workspace prefix (the document's `key`). */
    r2Key: text("r2_key").notNull(),
    name: text("name").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    sha256: text("sha256").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("assets_project_id_idx").on(t.projectId),
    index("assets_workspace_key_idx").on(t.workspaceId, t.r2Key),
  ],
);

/**
 * Third-party credentials per workspace (ARCHITECTURE §11): the BYO Anthropic key (P7-2), later
 * GitHub and Vercel. `encryptedToken` is sealed by `@zerocanvas/integrations` (AES-GCM) before it
 * reaches the database; this package never sees plaintext.
 */
export const integrations = sqliteTable(
  "integrations",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    encryptedToken: text("encrypted_token").notNull(),
    scopes: text("scopes").notNull().default(""),
    /** Non-secret display data, e.g. the key's last four characters. */
    meta: text("meta", { mode: "json" }).$type<Record<string, unknown>>(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.provider] })],
);

/** User skills (Pro, P7-5). `body` is stored already sanitized (`@zerocanvas/skills`). */
export const skills = sqliteTable(
  "skills",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    body: text("body").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("skills_workspace_id_idx").on(t.workspaceId)],
);

/**
 * Comment threads (PRD F18, ARCHITECTURE §7). A thread is pinned to a layer by id, at a point
 * given as fractions of the layer's box on one breakpoint, so the pin follows the layer when it
 * moves or resizes. `nodeId` null means a comment on the whole page. A thread whose layer no
 * longer exists is "detached"; that is worked out from the document, never stored, so undoing
 * the delete re-attaches it.
 */
export const commentThreads = sqliteTable(
  "comment_threads",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    pageId: text("page_id").notNull(),
    nodeId: text("node_id"),
    breakpoint: text("breakpoint", { enum: ["desktop", "tablet", "mobile"] }).notNull(),
    /** 0–1 across the layer's box. */
    x: real("x").notNull(),
    y: real("y").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    resolvedBy: text("resolved_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [index("comment_threads_project_idx").on(t.workspaceId, t.projectId, t.updatedAt)],
);

/** One message in a thread. `body` is plain text; mentions are member user ids. */
export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => commentThreads.id, { onDelete: "cascade" }),
    authorId: text("author_id").references(() => users.id, { onDelete: "set null" }),
    /** Shown when the author account is gone (and for temp-link guests in P9-3). */
    authorName: text("author_name").notNull(),
    /** A visitor of a temporary link (P9-3); null for members. */
    guestEmail: text("guest_email"),
    body: text("body").notNull(),
    mentions: text("mentions", { mode: "json" }).notNull().$type<string[]>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    editedAt: integer("edited_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("comments_thread_idx").on(t.threadId, t.createdAt)],
);

export const BUILD_STATUSES = ["queued", "building", "ready", "failed"] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];

/**
 * Static builds of a project (ARCHITECTURE §10, P9-1). The site is stored in R2 under
 * `ws/<workspaceId>/builds/<id>/site/`. Temporary links serve a build.
 */
export const builds = sqliteTable(
  "builds",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The version built (no foreign key: retention may remove the revision later). */
    revisionId: text("revision_id").notNull(),
    status: text("status", { enum: BUILD_STATUSES }).notNull(),
    /** Why it failed (`BuildError` in `@zerocanvas/protocol`). */
    error: text("error"),
    files: integer("files"),
    bytes: integer("bytes"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("builds_project_idx").on(t.workspaceId, t.projectId, t.createdAt)],
);

/** A project's temporary link (P9-2): one per project, so updating it keeps its address. */
export const tempLinks = sqliteTable(
  "temp_links",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The subdomain. */
    host: text("host").notNull().unique(),
    /** What visitors see; null until the first build is ready. */
    buildId: text("build_id"),
    /** The newest build; it replaces `buildId` when it succeeds. */
    nextBuildId: text("next_build_id"),
    passwordHash: text("password_hash"),
    /** Lets visitors comment and approve (P9-3). It is in the page, so it only keeps others out. */
    reviewKey: text("review_key"),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
    badge: integer("badge", { mode: "boolean" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("temp_links_workspace_idx").on(t.workspaceId, t.expiresAt)],
);

/** Where a project is published, and its latest run (P9-4, P9-5). One row per service. */
export const publishes = sqliteTable(
  "publishes",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["github", "vercel"] }).notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The repository and branch, or the Vercel project. */
    target: text("target", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** What the last successful run left there; null before it, and when the target changes. */
    last: text("last", { mode: "json" }).$type<Record<string, unknown>>(),
    runId: text("run_id").notNull(),
    revisionId: text("revision_id").notNull(),
    status: text("status", { enum: ["queued", "working", "done", "failed"] }).notNull(),
    error: text("error"),
    /** A branch someone else changed: its head, so the user can decide to build on it. */
    movedTo: text("moved_to"),
    acceptedHead: text("accepted_head"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.provider] }),
    index("publishes_run_idx").on(t.workspaceId, t.runId),
  ],
);

/** A workspace's subscription with the payments provider (P10-1). Webhooks write it. */
export const subscriptions = sqliteTable("subscriptions", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ["polar"] }).notNull(),
  subscriptionId: text("subscription_id").notNull(),
  customerId: text("customer_id"),
  /** Our product key (`pro-monthly`, `pro-yearly`), not the provider's id. */
  productKey: text("product_key").notNull(),
  status: text("status").notNull(),
  currentPeriodStart: integer("current_period_start", { mode: "timestamp_ms" }),
  currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
  cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull(),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
  /** The provider's `modified_at` of the newest event applied; older events are ignored. */
  providerModifiedAt: integer("provider_modified_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Pro trials, once per account (BILLING §4). Keyed by a hash of the normalized email, so a
 * deleted and re-created account can't start another; no address is stored.
 */
export const trials = sqliteTable("trials", {
  emailHash: text("email_hash").primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
});

/** Webhook deliveries already handled, by provider event id (idempotency, SECURITY T10). */
export const webhookEvents = sqliteTable("webhook_events", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  type: text("type").notNull(),
  workspaceId: text("workspace_id"),
  /** applied | ignored | stale */
  outcome: text("outcome").notNull(),
  receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Agent runs in progress, one row per turn (BILLING §3 "max concurrent agent runs", P10-3).
 * A run takes a lease that expires on its own, so a crashed turn can't hold a slot forever.
 */
export const agentRuns = sqliteTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("agent_runs_workspace_idx").on(t.workspaceId, t.expiresAt)],
);

/**
 * Top-up packs bought (BILLING §3, P10-2): extra agent credits or MCP calls for the usage
 * period they were bought in. One row per paid order, so a redelivered webhook grants nothing.
 */
export const topups = sqliteTable(
  "topups",
  {
    orderId: text("order_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(),
    amount: integer("amount").notNull(),
    period: text("period").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("topups_workspace_period_idx").on(t.workspaceId, t.period)],
);
