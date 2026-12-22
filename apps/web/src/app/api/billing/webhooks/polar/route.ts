import { billingConfig, handleBillingWebhook } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/**
 * Polar's webhook endpoint. No session and no Origin check: the Standard Webhooks signature is
 * the authentication (SECURITY T10).
 */
export async function POST(request: Request): Promise<Response> {
  const { env, db } = await getServerContext();
  return handleBillingWebhook(
    db,
    billingConfig(env as unknown as Record<string, unknown>),
    request,
  );
}
