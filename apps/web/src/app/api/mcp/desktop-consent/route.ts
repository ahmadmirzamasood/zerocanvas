import {
  DESKTOP_LOOPBACK_HOST,
  desktopConsentRequestSchema,
  type McpScope,
  signMcpConsentGrant,
  verifyMcpConsentRequest,
} from "@zerocanvas/protocol";
import { ApiFailure, json, notFound, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { requireVerifiedEmail } from "@/lib/server/verified";

export const dynamic = "force-dynamic";

/**
 * The desktop app connecting its local agents to the project the user has open (P11-23), without
 * the consent page. It gives the caller nothing the consent form doesn't: both need the user's
 * session and a request from the app's own origin, which no MCP client has. A client that calls
 * itself the desktop app, or returns to this computer, still lands on the consent page, because
 * `/authorize` sends every client there.
 */
export const POST = withWorkspace(async (ctx, request) => {
  const { env } = await getServerContext();
  const config = mcpEnv(env as unknown as Record<string, unknown>);
  if (!config)
    throw new ApiFailure("INTEGRATION_UNAVAILABLE", "MCP isn't set up on this server.", 503);
  const input = desktopConsentRequestSchema.parse(await readJson(request));
  const consent = await verifyMcpConsentRequest(input.request, config.ROOM_TOKEN_SECRET);
  if (!consent || consent.redirectHost !== DESKTOP_LOOPBACK_HOST)
    throw new ApiFailure("INVALID_INPUT", "This connection expired. Try again.", 400);
  requireVerifiedEmail(ctx, "connect an MCP client");
  const project = await ctx.repos.projects.get(input.projectId);
  if (!project) throw notFound();
  const scopes: McpScope[] = ["read", "write"];
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "mcp.grant",
    targetType: "mcp_client",
    targetId: consent.client,
    meta: { projects: [project.id], scopes, via: "desktop" },
  });
  return json({
    grant: await signMcpConsentGrant(
      {
        allow: true,
        rid: consent.rid,
        sub: ctx.user.id,
        ws: ctx.workspace.id,
        projects: [project.id],
        scopes,
        desktop: true,
      },
      config.ROOM_TOKEN_SECRET,
    ),
  });
});
