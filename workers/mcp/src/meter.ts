/**
 * MCP metering (BILLING §3, SECURITY T9): a per-client, per-minute rate limit and a weekly
 * quota per workspace (weeks start Monday 00:00 UTC), both checked and counted in one D1 statement each (`incrementWithinLimit`),
 * so parallel calls can't slip past. A screenshot counts as several calls.
 */
import { METRICS, PLANS, type PlanId, usagePeriod } from "@zerocanvas/billing";

export type UsageStore = {
  incrementWithinLimit(
    period: string,
    metric: string,
    by: number,
    max: number,
  ): Promise<number | null>;
};

export type MeterResult =
  | { ok: true; cost: number }
  | { ok: false; message: string; retryAfterSeconds?: number };

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function meterMcpCall(
  usage: UsageStore,
  input: { plan: PlanId; clientId: string; tool: string; now?: Date },
): Promise<MeterResult> {
  const now = input.now ?? new Date();
  const limits = PLANS[input.plan].limits;
  const minute = `min:${now.toISOString().slice(0, 16)}`;
  const perMinute = await usage.incrementWithinLimit(
    minute,
    `mcp_minute:${await sha(input.clientId)}`,
    1,
    limits.mcpCallsPerMinute,
  );
  if (perMinute === null)
    return {
      ok: false,
      message: `Rate limit: ${limits.mcpCallsPerMinute} calls a minute on the ${PLANS[input.plan].name} plan. Try again in a minute.`,
      retryAfterSeconds: 60 - now.getUTCSeconds(),
    };
  const cost = input.tool === "screenshot" ? limits.mcpScreenshotCost : 1;
  const weekly = await usage.incrementWithinLimit(
    usagePeriod(now),
    METRICS.mcpCalls,
    cost,
    limits.mcpCallsPerWeek,
  );
  if (weekly === null)
    return {
      ok: false,
      message: `This workspace has used its ${limits.mcpCallsPerWeek} MCP calls for the week. They reset on Monday at 00:00 UTC.`,
    };
  return { ok: true, cost };
}
