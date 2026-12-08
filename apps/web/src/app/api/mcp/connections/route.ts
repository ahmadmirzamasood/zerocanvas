import { json, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { listMcpConnectionViews } from "@/lib/server/mcp-connections";

export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (ctx) => {
  const { env } = await getServerContext();
  return json({
    connections: await listMcpConnectionViews(ctx, env as unknown as Record<string, unknown>),
  });
});
