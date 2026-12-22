import { withWorkspace } from "@/lib/server/api";
import { finishGitHub } from "@/lib/server/github";
import { publishDeps } from "@/lib/server/publish-deps";

export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (ctx, request) =>
  finishGitHub(ctx, await publishDeps(), request),
);
