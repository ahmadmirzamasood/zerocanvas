import { withWorkspace } from "@/lib/server/api";
import { connectGitHub } from "@/lib/server/github";
import { publishDeps } from "@/lib/server/publish-deps";

export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (ctx, request) =>
  connectGitHub(ctx, await publishDeps(), request),
);
