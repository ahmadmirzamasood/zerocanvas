import { checkoutRequest } from "@zerocanvas/protocol";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { billingConfig, startCheckout } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** Opens the provider's hosted checkout. Nothing changes here: the webhook switches the plan. */
export const POST = withWorkspace(async (ctx, request) => {
  const { product } = checkoutRequest.parse(await readJson(request));
  const { env } = await getServerContext();
  const config = billingConfig(env as unknown as Record<string, unknown>);
  return json(await startCheckout(ctx, config, product, request));
});
