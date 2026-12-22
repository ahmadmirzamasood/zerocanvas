import type { Metadata } from "next";
import { BillingPanel } from "@/components/settings/billing-panel";
import { billingConfig, billingStatus } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Billing · ZeroCanvas" };

export default async function BillingPage() {
  const ctx = await requireWorkspace();
  const { env, db } = await getServerContext();
  const status = await billingStatus(
    ctx,
    db,
    billingConfig(env as unknown as Record<string, unknown>),
  );
  return <BillingPanel initial={status} />;
}
