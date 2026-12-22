import { withWorkspace } from "@/lib/server/api";
import { exportCode } from "@/lib/server/code-export";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** Answers with the generated project as a ZIP (Pro). */
export const POST = withWorkspace<{ projectId: string }>(async (ctx, _request, { projectId }) => {
  const { env } = await getServerContext();
  return exportCode(ctx, env as unknown as Record<string, unknown>, projectId);
});
