import "server-only";
/**
 * Image export (PRD F22). The plan's largest scale is checked here, before any rendering starts,
 * and again by the agent worker, which renders the page (`workers/agent/src/export.ts`).
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import type { ImageExportInput, ImageExportLimitsDto } from "@zerocanvas/protocol";
import { ApiFailure, notFound } from "./api";
import { parseProjectId } from "./projects";
import { issueRoomToken } from "./rooms";

/** Browser time costs money, so a workspace can't start exports endlessly. Not a plan limit. */

export function imageExportLimits(ctx: WorkspaceContext): ImageExportLimitsDto {
  return { maxScale: limitFor(planForWorkspace(ctx.workspace), "imageExportMaxScale") };
}

export async function exportImage(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  projectId: string,
  input: ImageExportInput,
): Promise<Response> {
  const project = await ctx.repos.projects.get(parseProjectId(projectId));
  if (!project) throw notFound();
  const { maxScale } = imageExportLimits(ctx);
  if (input.scale > maxScale)
    throw new ApiFailure(
      "LIMIT_REACHED",
      `Your plan exports images up to ${maxScale}×. Upgrade to export at ${input.scale}×.`,
      403,
      { plan: planForWorkspace(ctx.workspace), limit: "imageExportMaxScale", max: maxScale },
    );
  const { token, agentUrl } = await issueRoomToken(ctx, env, project.id);
  const unavailable = new ApiFailure(
    "EXPORT_UNAVAILABLE",
    "Image export isn't working right now. Try again in a few minutes.",
    503,
  );
  if (!agentUrl) throw unavailable;
  const endpoint = new URL("/exports/image", agentUrl.replace(/^ws/, "http"));
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => null);
  if (res?.status === 429)
    throw new ApiFailure(
      "RATE_LIMITED",
      "You can export 60 images an hour in a workspace. Try again later.",
      429,
    );
  if (res?.status === 404)
    throw new ApiFailure("NOT_FOUND", "That page doesn't exist anymore. Reload the editor.", 404);
  if (res?.status === 422)
    throw new ApiFailure(
      "INVALID_INPUT",
      "That's too large for one image. Use a smaller scale, or export one section.",
      400,
    );
  if (!res?.ok) throw unavailable;
  return new Response(res.body, {
    headers: {
      "content-type": `image/${input.format}`,
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
