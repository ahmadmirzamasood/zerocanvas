import { exportAccount } from "@/lib/server/account";
import { accountDeps } from "@/lib/server/account-deps";
import { withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** The signed-in user's data as one JSON file (P10-5). */
export const GET = withWorkspace(async (ctx) => {
  const { env, db } = await getServerContext();
  const body = await exportAccount(ctx, accountDeps(ctx, env, db));
  const date = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="zerocanvas-export-${date}.json"`,
      "cache-control": "no-store",
    },
  });
});
