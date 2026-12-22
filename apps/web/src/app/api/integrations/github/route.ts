import { json, withWorkspace } from "@/lib/server/api";
import { disconnectGitHub } from "@/lib/server/github";

export const dynamic = "force-dynamic";

export const DELETE = withWorkspace(async (ctx) => {
  await disconnectGitHub(ctx);
  return json({});
});
