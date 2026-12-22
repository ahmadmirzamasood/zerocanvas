import type { Metadata } from "next";
import { ConnectionsPanel } from "@/components/settings/connections-panel";
import { mcpEndpointUrl } from "@/lib/connections";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { listMcpConnectionViews } from "@/lib/server/mcp-connections";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Connections · ZeroCanvas" };

export default async function ConnectionsPage() {
  const ctx = await requireWorkspace();
  const { env } = await getServerContext();
  const record = env as unknown as Record<string, unknown>;
  const mcp = mcpEnv(record);
  const connections = await listMcpConnectionViews(ctx, record).catch(() => null);
  return (
    <ConnectionsPanel
      initial={connections}
      mcpEndpoint={mcp ? mcpEndpointUrl(mcp.ZEROCANVAS_MCP_URL) : null}
    />
  );
}
