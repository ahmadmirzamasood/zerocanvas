import { imageExportInput } from "@zerocanvas/protocol";
import { json, notFound, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { exportImage, imageExportLimits } from "@/lib/server/exports";
import { parseProjectId } from "@/lib/server/projects";

export const dynamic = "force-dynamic";

/** The largest export scale the workspace's plan allows. */
export const GET = withWorkspace<{ projectId: string }>(async (ctx, _request, { projectId }) => {
  if (!(await ctx.repos.projects.get(parseProjectId(projectId)))) throw notFound();
  return json({ limits: imageExportLimits(ctx) });
});

/** Answers with the image of a page or layer at one breakpoint, format and scale. */
export const POST = withWorkspace<{ projectId: string }>(async (ctx, request, { projectId }) => {
  const input = imageExportInput.parse(await readJson(request));
  const { env } = await getServerContext();
  return exportImage(ctx, env as unknown as Record<string, unknown>, projectId, input);
});
