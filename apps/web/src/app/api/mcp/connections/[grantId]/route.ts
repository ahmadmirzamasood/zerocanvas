import { json, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { revokeMcpConnection } from "@/lib/server/mcp-connections";

export const dynamic = "force-dynamic";

export const DELETE = withWorkspace<{ grantId: string }>(async (ctx, _request, { grantId }) => {
  const { env } = await getServerContext();
  await revokeMcpConnection(ctx, env as unknown as Record<string, unknown>, grantId);
  return json({ ok: true });
});
