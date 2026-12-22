import { uuidv7 } from "@zerocanvas/db";
import { copyAssetsInput } from "@zerocanvas/protocol";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { copyAssets } from "@/lib/server/assets";

export const dynamic = "force-dynamic";

/** Brings images of another project in this workspace into this one, for a paste (P4B-12). */
export const POST = withWorkspace<{ projectId: string }>(async (ctx, request, { projectId }) => {
  const input = copyAssetsInput.parse(await readJson(request));
  return json(await copyAssets(ctx, projectId, input, () => uuidv7()));
});
