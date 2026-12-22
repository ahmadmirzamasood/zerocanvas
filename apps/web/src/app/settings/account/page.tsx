import type { Metadata } from "next";
import { AccountPanel } from "@/components/settings/account-panel";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Account · ZeroCanvas" };

export default async function AccountPage() {
  const ctx = await requireWorkspace();
  return <AccountPanel email={ctx.user.email} />;
}
