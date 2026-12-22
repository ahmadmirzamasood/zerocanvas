/**
 * Plan limits: the one config every feature reads (docs/product/BILLING.md §2–§3).
 * Numbers are the BILLING.md proposal; changing them is an owner decision. Enforcement is
 * server-side only (`assertWithinLimit`, or atomic checks in the repos that take a limit).
 */

export const UNLIMITED = Number.POSITIVE_INFINITY;

const MB = 1024 * 1024;
const GB = 1024 * MB;

export type PlanId = "free" | "pro";

export type PlanLimits = {
  /** Active (not deleted) projects per workspace. */
  projects: number;
  pagesPerProject: number;
  activeTempLinks: number;
  tempLinkMaxDays: number;
  /** Projects published to Vercel. */
  vercelProjects: number;
  assetStorageBytes: number;
  assetFiles: number;
  assetFileBytes: number;
  /** MCP calls per workspace per usage week (Monday 00:00 UTC). */
  mcpCallsPerWeek: number;
  mcpCallsPerMinute: number;
  mcpClients: number;
  /** MCP calls a screenshot counts as (BILLING §3: screenshots are expensive). */
  mcpScreenshotCost: number;
  customSkills: number;
  historyDays: number;
  namedVersions: number;
  imageExportMaxScale: number;
};

export type PlanFeatures = {
  codeCopy: boolean;
  codeExport: boolean;
  githubPush: boolean;
  clientReview: boolean;
  tempLinkPassword: boolean;
  /** "Made with ZeroCanvas" badge on temp links and Vercel deploys. */
  badge: boolean;
};

export type Plan = { id: PlanId; name: string; limits: PlanLimits; features: PlanFeatures };

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: {
    id: "free",
    name: "Free",
    limits: {
      projects: 3,
      pagesPerProject: 5,
      activeTempLinks: 1,
      tempLinkMaxDays: 7,
      vercelProjects: 1,
      assetStorageBytes: 250 * MB,
      assetFiles: 100,
      assetFileBytes: 5 * MB,
      mcpCallsPerWeek: 150,
      mcpCallsPerMinute: 20,
      mcpClients: 1,
      mcpScreenshotCost: 5,
      customSkills: 0,
      historyDays: 7,
      namedVersions: 3,
      imageExportMaxScale: 2,
    },
    features: {
      codeCopy: false,
      codeExport: false,
      githubPush: false,
      clientReview: false,
      tempLinkPassword: false,
      badge: true,
    },
  },
  pro: {
    id: "pro",
    name: "Pro",
    limits: {
      projects: UNLIMITED,
      pagesPerProject: 150,
      activeTempLinks: 25,
      tempLinkMaxDays: 90,
      vercelProjects: UNLIMITED,
      assetStorageBytes: 25 * GB,
      assetFiles: 10_000,
      assetFileBytes: 50 * MB,
      mcpCallsPerWeek: 50_000,
      mcpCallsPerMinute: 120,
      mcpClients: 10,
      mcpScreenshotCost: 2,
      customSkills: 50,
      historyDays: 365,
      namedVersions: UNLIMITED,
      imageExportMaxScale: 4,
    },
    features: {
      codeCopy: true,
      codeExport: true,
      githubPush: true,
      clientReview: true,
      tempLinkPassword: true,
      badge: false,
    },
  },
};

export type LimitKey = keyof PlanLimits;
export type FeatureKey = keyof PlanFeatures;

export function featureFor(plan: PlanId, key: FeatureKey): boolean {
  return PLANS[plan].features[key];
}

/** What a plan allows with generated code in Code View (P6-4). */
export function codeAccess(plan: PlanId): { copy: boolean; export: boolean; githubPush: boolean } {
  const f = PLANS[plan].features;
  return { copy: f.codeCopy, export: f.codeExport, githubPush: f.githubPush };
}

export function limitFor(plan: PlanId, key: LimitKey): number {
  return PLANS[plan].limits[key];
}

/** Human copy for a limit, used in errors ("3 projects"). */
const LIMIT_NOUN: Partial<Record<LimitKey, [string, string]>> = {
  projects: ["project", "projects"],
  pagesPerProject: ["page per project", "pages per project"],
  activeTempLinks: ["active temporary link", "active temporary links"],
};

export class LimitError extends Error {
  readonly plan: PlanId;
  readonly key: LimitKey;
  readonly limit: number;
  readonly current: number;

  constructor(plan: PlanId, key: LimitKey, limit: number, current: number) {
    const [one, many] = LIMIT_NOUN[key] ?? [key, key];
    super(
      `The ${PLANS[plan].name} plan includes ${limit} ${limit === 1 ? one : many}. ` +
        (key === "projects"
          ? "Delete a project you no longer need, or upgrade to Pro in Settings → Billing."
          : "Upgrade to Pro in Settings → Billing."),
    );
    this.plan = plan;
    this.key = key;
    this.limit = limit;
    this.current = current;
  }
}

/** Throws `LimitError` if `current + adding` would exceed the plan's limit. */
export function assertWithinLimit(plan: PlanId, key: LimitKey, current: number, adding = 1): void {
  const limit = limitFor(plan, key);
  if (current + adding > limit) throw new LimitError(plan, key, limit, current);
}

/**
 * What a workspace row says about its plan. The webhook handler and trials keep these two
 * columns up to date (`resolvePlan`); reading them needs no extra query.
 */
export type PlanState = { planId: string; planExpiresAt: Date | null };

/**
 * The plan a workspace is on now. Pro only while `planExpiresAt` is in the future (or unset),
 * so a missed cancellation webhook still lapses at the end of the paid period plus grace.
 */
export function planForWorkspace(workspace: PlanState, now: Date = new Date()): PlanId {
  if (workspace.planId !== "pro") return "free";
  if (workspace.planExpiresAt && workspace.planExpiresAt.getTime() <= now.getTime()) return "free";
  return "pro";
}

/** Start of the usage week that `now` falls in: Monday 00:00 UTC. */
export function weekStart(now: Date = new Date()): Date {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  // getUTCDay: Sunday 0 … Saturday 6; weeks start on Monday.
  return new Date(day - ((now.getUTCDay() + 6) % 7) * 86_400_000);
}

/** Weekly usage period key: the date of the week's Monday, e.g. `2026-12-07` (UTC). */
export function usagePeriod(now: Date = new Date()): string {
  return weekStart(now).toISOString().slice(0, 10);
}

/** Usage metrics (`usage.metric`). */
export const METRICS = {
  mcpCalls: "mcp_calls",
} as const;
