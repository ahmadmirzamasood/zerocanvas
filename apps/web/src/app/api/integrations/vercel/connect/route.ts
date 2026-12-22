import { withWorkspace } from "@/lib/server/api";
import { publishDeps } from "@/lib/server/publish-deps";
import { connectVercel } from "@/lib/server/vercel";

export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (ctx, request) =>
  connectVercel(ctx, await publishDeps(), request),
);
