import { renameProjectInput } from "@zerocanvas/protocol";
import { json, notFound, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { deleteProject, parseProjectId, renameProject, toDto } from "@/lib/server/projects";
import { removeTempLink, sitesDeps } from "@/lib/server/temp-link";

export const dynamic = "force-dynamic";
type Params = { projectId: string };

export const GET = withWorkspace<Params>(async (ctx, _request, { projectId }) => {
  const project = await ctx.repos.projects.get(parseProjectId(projectId));
  if (!project) throw notFound();
  return json({ project: toDto(project) });
});

/** Rename. */
export const PATCH = withWorkspace<Params>(async (ctx, request, { projectId }) => {
  const { name } = renameProjectInput.parse(await readJson(request));
  return json({ project: toDto(await renameProject(ctx, projectId, name)) });
});

/** Soft delete (restorable for 30 days). Its temporary link goes offline. */
export const DELETE = withWorkspace<Params>(async (ctx, _request, { projectId }) => {
  const project = await deleteProject(ctx, projectId);
  await removeTempLink(ctx, sitesDeps((await getServerContext()).env), projectId);
  return json({ project: toDto(project) });
});
