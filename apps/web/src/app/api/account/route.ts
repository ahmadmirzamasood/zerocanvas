import { deleteAccountInput } from "@zerocanvas/protocol";
import { deleteAccount } from "@/lib/server/account";
import { accountDeps } from "@/lib/server/account-deps";
import { json, readJson, withWorkspace } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/** Deletes the signed-in user's account (P10-5). Agents and MCP have no way to call this. */
export const DELETE = withWorkspace(async (ctx, request) => {
  const input = deleteAccountInput.parse(await readJson(request));
  const { env, db } = await getServerContext();
  return json(await deleteAccount(ctx, accountDeps(ctx, env, db), input));
});
