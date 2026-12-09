import { json, withWorkspace } from "@/lib/server/api";
import { usageStatus } from "@/lib/server/billing";

export const dynamic = "force-dynamic";

/** This week's usage against the plan's limits (Settings → Usage, warning banner). */
export const GET = withWorkspace(async (ctx) => json(await usageStatus(ctx)));
