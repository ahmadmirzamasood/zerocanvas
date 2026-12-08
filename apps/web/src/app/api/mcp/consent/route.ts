import {
  MCP_MAX_PROJECTS,
  signMcpConsentGrant,
  verifyMcpConsentRequest,
} from "@zerocanvas/protocol";
import { ApiFailure, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { parseProjectId } from "@/lib/server/projects";
import { requireVerifiedEmail } from "@/lib/server/verified";

export const dynamic = "force-dynamic";

/**
 * The consent form's answer: checks the signed request and that every chosen project is in the
 * caller's workspace, records the grant in the audit log, signs it and sends the browser back
 * to the MCP worker.
 */
export const POST = withWorkspace(async (ctx, request) => {
  const { env } = await getServerContext();
  const config = mcpEnv(env as unknown as Record<string, unknown>);
  if (!config)
    throw new ApiFailure("INTEGRATION_UNAVAILABLE", "MCP isn't set up on this server.", 503);
  const form = await request.formData();
  const consent = await verifyMcpConsentRequest(
    String(form.get("request") ?? ""),
    config.ROOM_TOKEN_SECRET,
  );
  if (!consent)
    throw new ApiFailure(
      "INVALID_INPUT",
      "This consent link expired. Start again from your client.",
      400,
    );
  const back = (grant: string) => {
    const url = new URL("/authorize/callback", config.ZEROCANVAS_MCP_URL);
    url.searchParams.set("grant", grant);
    return Response.redirect(url.toString(), 303);
  };
  if (form.get("decision") !== "allow")
    return back(
      await signMcpConsentGrant({ allow: false, rid: consent.rid }, config.ROOM_TOKEN_SECRET),
    );
  requireVerifiedEmail(ctx, "connect an MCP client");
  const chosen = [...new Set(form.getAll("project").map(String))].slice(0, MCP_MAX_PROJECTS);
  if (!chosen.length) throw new ApiFailure("INVALID_INPUT", "Pick at least one project.", 400);
  for (const id of chosen) {
    if (!(await ctx.repos.projects.get(parseProjectId(id))))
      throw new ApiFailure("NOT_FOUND", "That project doesn't exist or you can't access it.", 404);
  }
  // The user decides on write, whatever the client asked for: clients such as Claude Code request
  // only the advertised `read` (P7-6 staging), and the provider lets consent grant more.
  const scopes: ("read" | "write")[] = form.get("write") === "1" ? ["read", "write"] : ["read"];
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "mcp.grant",
    targetType: "mcp_client",
    targetId: consent.client.slice(0, 200),
    meta: { projects: chosen, scopes },
  });
  return back(
    await signMcpConsentGrant(
      {
        allow: true,
        rid: consent.rid,
        sub: ctx.user.id,
        ws: ctx.workspace.id,
        projects: chosen,
        scopes,
      },
      config.ROOM_TOKEN_SECRET,
    ),
  );
});
