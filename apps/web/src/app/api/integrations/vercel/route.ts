import { json, withWorkspace } from "@/lib/server/api";
import { publishDeps } from "@/lib/server/publish-deps";
import { disconnectVercel } from "@/lib/server/vercel";

export const dynamic = "force-dynamic";

export const DELETE = withWorkspace(async (ctx) => {
  await disconnectVercel(ctx, await publishDeps());
  return json({});
});
