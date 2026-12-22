import { withWorkspace } from "@/lib/server/api";
import { publishDeps } from "@/lib/server/publish-deps";
import { finishVercel } from "@/lib/server/vercel";

export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (ctx, request) =>
  finishVercel(ctx, await publishDeps(), request),
);
