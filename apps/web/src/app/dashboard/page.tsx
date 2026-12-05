import { limitFor, PLANS, planForWorkspace } from "@zerocanvas/billing";
import type { Metadata } from "next";
import Link from "next/link";
import { SignOutButton } from "@/components/auth/auth-forms";
import { NewProjectDialog } from "@/components/dashboard/new-project-dialog";
import { ProjectCard, TrashRow } from "@/components/dashboard/projects";
import { UsageWarning } from "@/components/dashboard/usage-warning";
import { billingConfig, usageStatus } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";
import { toDto } from "@/lib/server/projects";
import { requireWorkspace } from "@/lib/server/session";

// Session-dependent: never prerender at build time (it would open the local D1 from several
// build workers at once and fail with SQLITE_BUSY).
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Dashboard · ZeroCanvas" };

export default async function DashboardPage() {
  const ctx = await requireWorkspace();
  const { user, workspace, repos } = ctx;
  const { env } = await getServerContext();
  const [projects, trash] = await Promise.all([repos.projects.list(), repos.projects.listTrash()]);
  const now = Date.now();
  const plan = planForWorkspace(workspace);
  const max = limitFor(plan, "projects");
  const [readOnly, usage] = await Promise.all([
    repos.projects.readOnlyIds(max),
    usageStatus(ctx, billingConfig(env as unknown as Record<string, unknown>)),
  ]);
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col gap-8 px-4 py-8">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="font-semibold">ZeroCanvas</span>
          <span className="rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
            {workspace.name}
          </span>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <Link href="/settings/usage" className="text-muted-foreground hover:text-foreground">
            Usage
          </Link>
          <Link href="/settings/billing" className="text-muted-foreground hover:text-foreground">
            {plan === "free" ? "Upgrade" : "Billing"}
          </Link>
          <span data-testid="signed-in-email" className="truncate">
            {user.email}
          </span>
          <SignOutButton />
        </div>
      </header>

      <UsageWarning usage={usage} />

      <section aria-labelledby="projects-heading" className="grid gap-4">
        <div className="flex items-center justify-between gap-4">
          <div className="grid gap-1">
            <h1 id="projects-heading" className="text-2xl font-semibold tracking-tight">
              Projects
            </h1>
            <p className="text-xs text-muted-foreground" data-testid="project-usage">
              {Number.isFinite(max) && projects.length > max
                ? `${projects.length} projects · the ${PLANS[plan].name} plan edits the newest ${max}`
                : Number.isFinite(max)
                  ? `${projects.length} of ${max} projects · ${PLANS[plan].name} plan`
                  : `${projects.length} projects · ${PLANS[plan].name} plan`}
            </p>
          </div>
          <NewProjectDialog />
        </div>
        {projects.length === 0 ? (
          <div className="grid justify-items-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm">
            <h2 className="text-base font-medium">Start your first site</h2>
            <p className="max-w-md text-muted-foreground">
              Choose New project, then a starting point (Blank, Landing page, Portfolio or SaaS) and
              the code you want: Next.js or Astro. The template is only a start; change any of it.
            </p>
            <p className="max-w-md text-muted-foreground">
              New to ZeroCanvas? In the editor, the ? button in the top bar takes you on a short
              tour.
            </p>
          </div>
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Projects">
            {projects.map((p) => (
              <ProjectCard key={p.id} project={{ ...toDto(p), readOnly: readOnly.has(p.id) }} />
            ))}
          </ul>
        )}
      </section>

      {trash.length > 0 ? (
        <section aria-labelledby="trash-heading" className="grid gap-2">
          <h2 id="trash-heading" className="text-sm font-medium text-muted-foreground">
            Recently deleted
          </h2>
          <ul className="divide-y rounded-xl border px-4" aria-label="Recently deleted">
            {trash.map((p) => (
              <TrashRow key={p.id} project={toDto(p)} now={now} />
            ))}
          </ul>
        </section>
      ) : null}
    </main>
  );
}
