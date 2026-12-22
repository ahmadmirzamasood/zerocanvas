import { writeSite } from "@zerocanvas/protocol";
import { json, notFound, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/**
 * Local only: turns on client review for a published link, for e2e tests. Client review is Pro,
 * and every workspace is on Free until subscriptions exist (P10).
 */
export const POST = withWorkspace<{ projectId: string }>(async (ctx, _request, { projectId }) => {
  const { env, authEnv } = await getServerContext();
  const link = await ctx.repos.tempLinks.get(projectId);
  if (authEnv.ZEROCANVAS_ENV !== "local" || !link) throw notFound();
  const saved = await ctx.repos.tempLinks.save({ ...link, reviewKey: crypto.randomUUID() }, 99);
  if ("host" in saved) await writeSite(env.CONFIG, saved);
  return json({});
});
