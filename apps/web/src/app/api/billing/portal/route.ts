import { json, withWorkspace } from "@/lib/server/api";
import { billingConfig, openPortal } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** The provider's customer portal: change plan, payment method, cancel, invoices. */
export const POST = withWorkspace(async (ctx) => {
  const { env } = await getServerContext();
  return json(await openPortal(ctx, billingConfig(env as unknown as Record<string, unknown>)));
});
