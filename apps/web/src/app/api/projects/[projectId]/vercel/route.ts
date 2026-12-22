import { vercelPublishInput } from "@zerocanvas/protocol";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { publishDeps } from "@/lib/server/publish-deps";
import { publishToVercel, vercelStatus } from "@/lib/server/vercel";

export const dynamic = "force-dynamic";
type Params = { projectId: string };

export const GET = withWorkspace<Params>(async (ctx, _request, { projectId }) =>
  json(await vercelStatus(ctx, await publishDeps(), projectId)),
);

export const POST = withWorkspace<Params>(async (ctx, request, { projectId }) => {
  const input = vercelPublishInput.parse(await readJson(request));
  return json(await publishToVercel(ctx, await publishDeps(), projectId, input), 202);
});
