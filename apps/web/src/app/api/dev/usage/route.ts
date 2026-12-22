import { METRICS, usagePeriod } from "@zerocanvas/billing";
import { z } from "zod";
import { json, notFound, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

const body = z.strictObject({
  metric: z.enum([METRICS.mcpCalls]),
  count: z.number().int().min(1).max(100_000),
});

/** Local only: adds usage this week, so e2e can reach the 80% and 100% warnings quickly. */
export const POST = withWorkspace(async (ctx, request) => {
  const { authEnv } = await getServerContext();
  if (authEnv.ZEROCANVAS_ENV !== "local") throw notFound();
  const { metric, count } = body.parse(await readJson(request));
  return json({ used: await ctx.repos.usage.increment(usagePeriod(), metric, count) });
});
