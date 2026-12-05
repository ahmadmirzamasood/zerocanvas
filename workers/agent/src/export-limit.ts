/**
 * Hourly export caps per workspace (SECURITY "Abuse / cost": rate limits on exports). Kept here,
 * at the endpoints, rather than in the web API: a room token opens these endpoints directly,
 * so a cap in the web app alone could be stepped around. One D1 statement each.
 *
 * The export modules are loaded lazily and get the check as an `ExportGate` from `index.ts`, so
 * they stay free of database code and tests can pass a gate of their own.
 */
import { createDb, forWorkspace } from "@zerocanvas/db";

export const EXPORT_LIMITS = {
  image_exports: { perHour: 60, noun: "images" },
  code_exports: { perHour: 30, noun: "code exports" },
} as const;
export type ExportMetric = keyof typeof EXPORT_LIMITS;

export async function exportAllowed(
  usage: Pick<ReturnType<typeof forWorkspace>, "usage">["usage"],
  metric: ExportMetric,
  now: Date = new Date(),
): Promise<boolean> {
  const hour = now.toISOString().slice(0, 13);
  return (
    (await usage.incrementWithinLimit(hour, metric, 1, EXPORT_LIMITS[metric].perHour)) !== null
  );
}

export type ExportGate = (workspaceId: string, metric: ExportMetric) => Promise<boolean>;

export function exportGate(env: { DB: D1Database }): ExportGate {
  return (ws, metric) => exportAllowed(forWorkspace(createDb(env.DB), ws).usage, metric);
}
