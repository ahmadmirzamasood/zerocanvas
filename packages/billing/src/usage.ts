/**
 * Usage meters (BILLING §3, P10-2). Meters warn at 80% and stop at 100%; weekly meters start
 * again every Monday 00:00 UTC.
 */
import { weekStart } from "./plans.ts";

export const WARN_AT = 0.8;

export type UsageLevel = "ok" | "warn" | "full";

/** `warn` from 80% of the limit, `full` at 100%. An unlimited or zero limit never warns. */
export function usageLevel(used: number, limit: number): UsageLevel {
  if (!Number.isFinite(limit) || limit <= 0) return "ok";
  if (used >= limit) return "full";
  return used >= limit * WARN_AT ? "warn" : "ok";
}

/** First moment of the next usage week (Monday 00:00 UTC), when weekly counters start again. */
export function nextPeriodStart(now: Date = new Date()): Date {
  return new Date(weekStart(now).getTime() + 7 * 86_400_000);
}
