import type { Metadata } from "next";
import { UsagePanel } from "@/components/settings/usage-panel";
import { usageStatus } from "@/lib/server/billing";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Usage · ZeroCanvas" };

export default async function UsagePage() {
  return <UsagePanel initial={await usageStatus(await requireWorkspace())} />;
}
