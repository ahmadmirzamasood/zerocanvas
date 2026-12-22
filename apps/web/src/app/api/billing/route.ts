import { json, withWorkspace } from "@/lib/server/api";
import { billingConfig, billingStatus } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** The workspace's plan, subscription and trial (Settings → Billing). */
export const GET = withWorkspace(async (ctx) => {
  const { env, db } = await getServerContext();
  return json(
    await billingStatus(ctx, db, billingConfig(env as unknown as Record<string, unknown>)),
  );
});
