import "server-only";
import type { WorkspaceContext } from "@zerocanvas/auth";
import {
  type McpConnection,
  mcpConnectionsResponseSchema,
  signMcpConnectionsRequest,
} from "@zerocanvas/protocol";
import { ApiFailure } from "./api";
import { mcpEnv } from "./mcp";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const unavailable = () =>
  new ApiFailure(
    "INTEGRATION_UNAVAILABLE",
    "Connected MCP clients can't be loaded right now. Try again in a minute.",
    503,
  );

/**
 * Settings → Connections (SECURITY: MCP row, "revoke in Settings"). The MCP worker holds the
 * OAuth grants, so the app asks it, with a request signed for this user and workspace only.
 */
async function ask(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  input: { action: "list" } | { action: "revoke"; grantId: string },
  fetcher: Fetch,
) {
  const config = mcpEnv(env);
  if (!config) return null;
  const token = await signMcpConnectionsRequest(
    { ...input, sub: ctx.user.id, ws: ctx.workspace.id },
    config.ROOM_TOKEN_SECRET,
  );
  const res = await fetcher(new URL("/connections", config.ZEROCANVAS_MCP_URL).toString(), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (!res?.ok) throw unavailable();
  return res;
}

/** This user's MCP clients in the current workspace; empty where MCP isn't set up. */
export async function listMcpConnections(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  fetcher: Fetch = fetch,
): Promise<McpConnection[]> {
  const res = await ask(ctx, env, { action: "list" }, fetcher);
  if (!res) return [];
  const parsed = mcpConnectionsResponseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw unavailable();
  return parsed.data.connections;
}

/** Disconnects one client: its grant and every token issued under it stop working. */
export async function revokeMcpConnection(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  grantId: string,
  fetcher: Fetch = fetch,
) {
  const id = grantId.slice(0, 512);
  const current = await listMcpConnections(ctx, env, fetcher);
  const target = current.find((c) => c.id === id);
  if (!target)
    throw new ApiFailure("NOT_FOUND", "That connection is already gone. Reload the page.", 404);
  await ask(ctx, env, { action: "revoke", grantId: id }, fetcher);
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "mcp.revoke",
    targetType: "mcp_client",
    targetId: target.client.slice(0, 200),
    meta: { grant: id },
  });
}
