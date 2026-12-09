/**
 * Spend watch (P10-7, SECURITY "anomaly alerts on spend"): once a day, totals of what costs us
 * money are compared with thresholds. An alert goes to the log (`[spend-alert]`) and, when
 * configured, by email to the owner, at most once a day. Cloudflare's own billing alerts are
 * the backstop (docs/runbooks/backups-and-monitoring.md).
 */
import { METRICS, usagePeriod } from "@zerocanvas/billing";
import { type Db, platformStatsRepo } from "@zerocanvas/db";

const DAY_MS = 86_400_000;
const GB = 1024 ** 3;

/** Rough unit costs in USD, for an estimate; override with env vars as real bills come in. */
export const DEFAULT_COSTS = {
  /** One site build in a container (a few vCPU-minutes). */
  build: 0.02,
  /** R2 storage per GB-month. */
  storageGbMonth: 0.015,
};

export const DEFAULT_THRESHOLDS = {
  /** Estimated month-to-date spend. */
  monthlyUsd: 100,
  /** Builds in the last 24 hours, all workspaces. */
  dailyBuilds: 1000,
  /** Builds in the last 24 hours by one workspace (abuse). */
  workspaceDailyBuilds: 200,
  /** Stored asset bytes. */
  storageGb: 50,
};

export type SpendSnapshot = {
  /** The calendar month the estimate covers, e.g. `2026-12`. */
  period: string;
  /** MCP calls this usage week, all workspaces (they cost us requests, not model tokens). */
  mcpCalls: number;
  buildsToday: number;
  buildsThisMonth: number;
  topBuilder: { workspaceId: string; builds: number } | null;
  storageBytes: number;
};

export type SpendAlert = { kind: string; message: string };

export function estimateUsd(s: SpendSnapshot, costs = DEFAULT_COSTS): number {
  const usd = s.buildsThisMonth * costs.build + (s.storageBytes / GB) * costs.storageGbMonth;
  return Math.round(usd * 100) / 100;
}

/** Pure: which thresholds the snapshot passes. */
export function checkSpend(
  s: SpendSnapshot,
  thresholds = DEFAULT_THRESHOLDS,
  costs = DEFAULT_COSTS,
): SpendAlert[] {
  const alerts: SpendAlert[] = [];
  const usd = estimateUsd(s, costs);
  if (usd > thresholds.monthlyUsd)
    alerts.push({
      kind: "monthly",
      message: `Estimated spend for ${s.period} is $${usd.toFixed(2)} (alert above $${thresholds.monthlyUsd}): ${s.buildsThisMonth} builds, ${(s.storageBytes / GB).toFixed(1)} GB stored.`,
    });
  if (s.buildsToday > thresholds.dailyBuilds)
    alerts.push({
      kind: "builds",
      message: `${s.buildsToday} builds in the last 24 hours (alert above ${thresholds.dailyBuilds}).`,
    });
  if (s.topBuilder && s.topBuilder.builds > thresholds.workspaceDailyBuilds)
    alerts.push({
      kind: "workspace-builds",
      message: `Workspace ${s.topBuilder.workspaceId} ran ${s.topBuilder.builds} builds in the last 24 hours (alert above ${thresholds.workspaceDailyBuilds}). Check it for abuse.`,
    });
  if (s.storageBytes > thresholds.storageGb * GB)
    alerts.push({
      kind: "storage",
      message: `${(s.storageBytes / GB).toFixed(1)} GB of assets stored (alert above ${thresholds.storageGb} GB).`,
    });
  return alerts;
}

export async function spendSnapshot(db: Db, now: Date): Promise<SpendSnapshot> {
  const stats = platformStatsRepo(db);
  const period = now.toISOString().slice(0, 7);
  const monthStart = new Date(`${period}-01T00:00:00Z`);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const [mcpCalls, buildsToday, buildsThisMonth, top, storageBytes] = await Promise.all([
    stats.usageTotal(usagePeriod(now), METRICS.mcpCalls),
    stats.buildsSince(dayAgo),
    stats.buildsSince(monthStart),
    stats.topBuilders(dayAgo, 1),
    stats.assetBytes(),
  ]);
  return {
    period,
    mcpCalls,
    buildsToday,
    buildsThisMonth,
    topBuilder: top[0] ?? null,
    storageBytes,
  };
}

export type SpendEnv = {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  ZEROCANVAS_ALERT_EMAIL?: string;
  SPEND_ALERT_MONTHLY_USD?: string;
  SPEND_ALERT_DAILY_BUILDS?: string;
  SPEND_ALERT_WORKSPACE_DAILY_BUILDS?: string;
  SPEND_ALERT_STORAGE_GB?: string;
};

function thresholdsFrom(env: SpendEnv): typeof DEFAULT_THRESHOLDS {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return v && Number.isFinite(x) && x > 0 ? x : d;
  };
  return {
    monthlyUsd: n(env.SPEND_ALERT_MONTHLY_USD, DEFAULT_THRESHOLDS.monthlyUsd),
    dailyBuilds: n(env.SPEND_ALERT_DAILY_BUILDS, DEFAULT_THRESHOLDS.dailyBuilds),
    workspaceDailyBuilds: n(
      env.SPEND_ALERT_WORKSPACE_DAILY_BUILDS,
      DEFAULT_THRESHOLDS.workspaceDailyBuilds,
    ),
    storageGb: n(env.SPEND_ALERT_STORAGE_GB, DEFAULT_THRESHOLDS.storageGb),
  };
}

type Kv = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
};

/** The daily run: snapshot, check, log, and email the owner once a day if anything fired. */
export async function watchSpend(
  db: Db,
  kv: Kv,
  env: SpendEnv,
  now: Date = new Date(),
  send: typeof fetch = fetch,
): Promise<{ alerts: SpendAlert[]; emailed: boolean; snapshot: SpendSnapshot }> {
  const snapshot = await spendSnapshot(db, now);
  const alerts = checkSpend(snapshot, thresholdsFrom(env));
  if (alerts.length === 0) return { alerts, emailed: false, snapshot };
  for (const a of alerts) console.warn(`[spend-alert] ${a.kind}: ${a.message}`);
  const key = `spend-alert:${now.toISOString().slice(0, 10)}`;
  if (await kv.get(key)) return { alerts, emailed: false, snapshot };
  await kv.put(key, "1", { expirationTtl: 2 * 86_400 });
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !env.ZEROCANVAS_ALERT_EMAIL)
    return { alerts, emailed: false, snapshot };
  const res = await send("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: env.ZEROCANVAS_ALERT_EMAIL,
      subject: `ZeroCanvas spend alert (${alerts.length})`,
      text: `${alerts.map((a) => `- ${a.message}`).join("\n")}\n\nThresholds and steps: docs/runbooks/backups-and-monitoring.md`,
    }),
  });
  return { alerts, emailed: res.ok, snapshot };
}
