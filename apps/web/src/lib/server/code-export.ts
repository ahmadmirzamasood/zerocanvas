import "server-only";
import type { WorkspaceContext } from "@zerocanvas/auth";
import { featureFor, planForWorkspace } from "@zerocanvas/billing";
import { ApiFailure, notFound } from "./api";
import { parseProjectId } from "./projects";
import { issueRoomToken, toolsWorkerUrl } from "./rooms";

/**
 * The project as a ZIP (PRD F23, Pro). The plan is checked here and again by the tools worker,
 * which compiles the project (`workers/agent/src/export-code.ts`). Each export is audit-logged.
 */
export async function exportCode(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  projectId: string,
): Promise<Response> {
  const project = await ctx.repos.projects.get(parseProjectId(projectId));
  if (!project) throw notFound();
  if (!featureFor(planForWorkspace(ctx.workspace), "codeExport"))
    throw new ApiFailure("PLAN_REQUIRED", "Code export is part of Pro.", 403);
  const { token } = await issueRoomToken(ctx, env, project.id);
  const endpoint = toolsWorkerUrl(env, "/exports/code");
  const res = endpoint
    ? await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => null)
    : null;
  if (res?.status === 429)
    throw new ApiFailure(
      "RATE_LIMITED",
      "You can export the code 30 times an hour in a workspace. Try again later.",
      429,
    );
  if (res?.status === 422)
    throw new ApiFailure(
      "INVALID_INPUT",
      "An image used in the project is missing. Replace it, then export again.",
      400,
    );
  if (!res?.ok)
    throw new ApiFailure(
      "EXPORT_UNAVAILABLE",
      "Code export isn't working right now. Try again in a few minutes.",
      503,
    );
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "project.export_code",
    targetType: "project",
    targetId: project.id,
  });
  const name =
    project.name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[^\w-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  return new Response(res.body, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${name}.zip"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
