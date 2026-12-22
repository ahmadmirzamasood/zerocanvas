import { json, withWorkspace } from "@/lib/server/api";
import { startTrial } from "@/lib/server/billing";

export const dynamic = "force-dynamic";

/** Starts the 14-day Pro trial (once per account, no card). */
export const POST = withWorkspace(async (ctx) => json(await startTrial(ctx)));
