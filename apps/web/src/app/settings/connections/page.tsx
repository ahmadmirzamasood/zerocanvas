import type { Metadata } from "next";
import { ConnectionsPanel } from "@/components/settings/connections-panel";
import { getServerContext } from "@/lib/server/context";
import { listMcpConnectionViews } from "@/lib/server/mcp-connections";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Connections · ZeroCanvas" };

export default async function ConnectionsPage() {
  const ctx = await requireWorkspace();
  const { env } = await getServerContext();
  const connections = await listMcpConnectionViews(
    ctx,
    env as unknown as Record<string, unknown>,
  ).catch(() => null);
  return <ConnectionsPanel initial={connections} />;
}
