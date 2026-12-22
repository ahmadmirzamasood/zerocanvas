import { githubPublishInput } from "@zerocanvas/protocol";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { githubStatus, publishToGitHub } from "@/lib/server/github";
import { publishDeps } from "@/lib/server/publish-deps";

export const dynamic = "force-dynamic";
type Params = { projectId: string };

export const GET = withWorkspace<Params>(async (ctx, _request, { projectId }) =>
  json(await githubStatus(ctx, (await publishDeps()).github, projectId)),
);

/** Pushes a version to the user's repository (Pro). */
export const POST = withWorkspace<Params>(async (ctx, request, { projectId }) => {
  const input = githubPublishInput.parse(await readJson(request));
  return json(await publishToGitHub(ctx, await publishDeps(), projectId, input), 202);
});
