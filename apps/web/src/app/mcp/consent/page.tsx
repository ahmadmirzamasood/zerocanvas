import { workspacesRepo } from "@zerocanvas/db";
import { verifyMcpConsentRequest } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { getSession, requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connect an MCP client · ZeroCanvas" };

/**
 * MCP consent (P7-6, SECURITY: MCP row): the user picks the workspace, the projects and whether
 * the client may change them. The request comes signed from the MCP worker; the choice goes back
 * signed through `/api/mcp/consent`.
 */
export default async function McpConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ request?: string; workspace?: string }>;
}) {
  const params = await searchParams;
  const token = params.request ?? "";
  if (!(await getSession())) {
    const back = `/mcp/consent?request=${encodeURIComponent(token)}`;
    redirect(`/sign-in?next=${encodeURIComponent(back)}`);
  }
  const { env, db } = await getServerContext();
  const config = mcpEnv(env as unknown as Record<string, unknown>);
  const request = config ? await verifyMcpConsentRequest(token, config.ROOM_TOKEN_SECRET) : null;
  if (!request)
    return (
      <main className="mx-auto grid max-w-md gap-3 p-8">
        <h1 className="text-xl font-semibold">This link expired</h1>
        <p className="text-muted-foreground">Start connecting again from your MCP client.</p>
      </main>
    );
  const ctx = await requireWorkspace(params.workspace ?? null);
  const memberships = await workspacesRepo(db).listForUser(ctx.user.id);
  const projects = await ctx.repos.projects.list();
  const wantsWrite = request.scopes.includes("write");
  return (
    <main className="mx-auto grid max-w-lg gap-6 p-8">
      <header className="grid gap-1">
        <h1 className="text-xl font-semibold">Connect {request.client}</h1>
        <p className="text-sm text-muted-foreground">
          {request.client} (returning to {request.redirectHost}) wants to use ZeroCanvas through
          MCP. It will reach only the projects you pick, and any it creates.
        </p>
      </header>
      {memberships.length > 1 ? (
        <form method="get" className="flex items-end gap-2">
          <input type="hidden" name="request" value={token} />
          <label className="grid flex-1 gap-1 text-sm">
            Workspace
            <select
              name="workspace"
              defaultValue={ctx.workspace.id}
              className="rounded-md border px-2 py-1.5"
            >
              {memberships.map((m) => (
                <option key={m.workspace.id} value={m.workspace.id}>
                  {m.workspace.name}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" variant="outline" size="sm">
            Switch
          </Button>
        </form>
      ) : null}
      <form
        method="post"
        action={`/api/mcp/consent?workspace=${ctx.workspace.id}`}
        className="grid gap-5"
      >
        <input type="hidden" name="request" value={token} />
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">Projects in {ctx.workspace.name}</legend>
          {projects.length === 0 ? (
            <p className="text-sm text-muted-foreground">This workspace has no projects yet.</p>
          ) : (
            projects.map((p) => (
              <label key={p.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="project" value={p.id} />
                {p.name}
                <span className="text-muted-foreground">
                  {p.framework === "nextjs" ? "Next.js" : "Astro"}
                </span>
              </label>
            ))
          )}
        </fieldset>
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">Access</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked disabled readOnly /> Read the design and generated code
          </label>
          {/* Offered even when the client asked only for read: MCP clients request the scopes
              the server advertises, and it advertises only the required `read`. */}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="write" value="1" defaultChecked={wantsWrite} /> Change the
            design and create projects. Every change is logged; it can never publish, push or delete
            projects.
          </label>
        </fieldset>
        <p className="text-xs text-muted-foreground">
          Calls count toward your plan's weekly MCP calls; a screenshot counts as several. You can
          disconnect it at any time in{" "}
          <Link className="underline underline-offset-4" href="/settings/connections">
            Settings → Connections
          </Link>
          .
        </p>
        <div className="flex gap-2">
          <Button type="submit" name="decision" value="allow" disabled={projects.length === 0}>
            Allow
          </Button>
          <Button type="submit" name="decision" value="deny" variant="outline">
            Deny
          </Button>
        </div>
      </form>
    </main>
  );
}
