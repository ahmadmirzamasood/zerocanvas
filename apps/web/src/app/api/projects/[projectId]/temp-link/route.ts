import { tempLinkInput } from "@zerocanvas/protocol";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { publishTempLink, removeTempLink, sitesDeps, tempLinkStatus } from "@/lib/server/temp-link";

export const dynamic = "force-dynamic";
type Params = { projectId: string };

const deps = async () => sitesDeps((await getServerContext()).env);

export const GET = withWorkspace<Params>(async (ctx, _request, { projectId }) =>
  json(await tempLinkStatus(ctx, await deps(), projectId)),
);

/** Builds a version and puts it on the project's link. */
export const POST = withWorkspace<Params>(async (ctx, request, { projectId }) => {
  const input = tempLinkInput.parse(await readJson(request));
  return json(await publishTempLink(ctx, await deps(), projectId, input), 202);
});

export const DELETE = withWorkspace<Params>(async (ctx, _request, { projectId }) => {
  await removeTempLink(ctx, await deps(), projectId);
  return json({});
});
