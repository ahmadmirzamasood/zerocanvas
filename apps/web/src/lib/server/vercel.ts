import "server-only";
/**
 * Publishing to Vercel (PRD F20, P9-5), in the user's own account. The code is uploaded, or (Pro)
 * pushed to the project's GitHub repository, which Vercel deploys.
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import { featureFor, limitFor, planForWorkspace } from "@zerocanvas/billing";
import type { Publish } from "@zerocanvas/db";
import {
  openVercelAccount,
  sealVercelAccount,
  type VercelDeployment,
  VercelError,
  type vercel,
} from "@zerocanvas/integrations";
import {
  type githubLast,
  githubTarget,
  newSiteHost,
  type PublishRun,
  publishErrorMessage,
  type VercelPublishInput,
  type VercelPublishStatus,
  vercelLast,
  vercelTarget,
} from "@zerocanvas/protocol";
import type { z } from "zod";
import { ApiFailure, notFound } from "./api";
import { type GitHubDeps, githubAccount, publishToGitHub, requireGitHubPro } from "./github";
import { parseProjectId } from "./projects";
import { cookie, pending, random, redirect, runView } from "./publishing";
import { requireVerifiedEmail } from "./verified";

export type VercelDeps = GitHubDeps & { vercel: ReturnType<typeof vercel> | null };

/** A commit Vercel hasn't picked up after this long won't be. */
const PICKUP_MS = 10 * 60_000;

const unavailable = () =>
  new ApiFailure("INTEGRATION_UNAVAILABLE", "Vercel isn't set up on this server yet.", 503);

async function account(ctx: WorkspaceContext, deps: VercelDeps) {
  const row = await ctx.repos.integrations.get("vercel");
  return openVercelAccount(row?.encryptedToken, deps.secret, ctx.workspace.id);
}

export async function connectVercel(
  ctx: WorkspaceContext,
  deps: VercelDeps,
  request: Request,
): Promise<Response> {
  if (!deps.vercel) throw unavailable();
  const id = new URL(request.url).searchParams.get("project") ?? "";
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  const state = random();
  return redirect(
    deps.vercel.connectUrl(state),
    cookie(deps.appUrl, "vercel", `${state}..${project.id}`, 900),
  );
}

/** Vercel sends the user back here. */
export async function finishVercel(
  ctx: WorkspaceContext,
  deps: VercelDeps,
  request: Request,
): Promise<Response> {
  if (!deps.vercel || !deps.secret) throw unavailable();
  const query = new URL(request.url).searchParams;
  const [state, , projectId = ""] = pending(request, deps.appUrl, "vercel") ?? [];
  const back = `${deps.appUrl}/${projectId && `p/${parseProjectId(projectId)}?publish=vercel`}`;
  const code = query.get("code");
  // Expired, or not started here (an install from Vercel's marketplace has no state).
  const connected =
    state && query.get("state") === state && code
      ? await deps.vercel.connect({
          code,
          redirectUri: `${deps.appUrl}/api/integrations/vercel/callback`,
        })
      : null;
  if (connected) {
    await ctx.repos.integrations.put("vercel", {
      encryptedToken: await sealVercelAccount(connected, deps.secret, ctx.workspace.id),
      meta: {},
    });
    await ctx.repos.audit.record({
      actorUserId: ctx.user.id,
      action: "integration.connect",
      targetType: "integration",
      targetId: "vercel",
    });
  }
  return redirect(back, cookie(deps.appUrl, "vercel", "", 0));
}

/** Also removes the integration on Vercel. Sites stay online: they belong to the user. */
export async function disconnectVercel(ctx: WorkspaceContext, deps: VercelDeps): Promise<void> {
  const connected = await account(ctx, deps);
  if (deps.vercel && connected) await deps.vercel.disconnect(connected);
  if (await ctx.repos.integrations.remove("vercel"))
    await ctx.repos.audit.record({
      actorUserId: ctx.user.id,
      action: "integration.disconnect",
      targetType: "integration",
      targetId: "vercel",
    });
}

/** The repository the project pushes to (GitHub tab), while it is still in the user's list. */
async function chosenRepository(ctx: WorkspaceContext, push: Publish | null) {
  const target = githubTarget.safeParse(push?.target).data;
  const known = target && (await githubAccount(ctx))?.repos.find((r) => r.id === target.repo.id);
  return known ? { id: known.id, name: known.fullName, branch: target.branch } : null;
}

function deploymentRun(d: VercelDeployment | null, since: Date): PublishRun {
  if (d?.state === "ready") return { state: "done", url: d.url ?? "", at: since.toISOString() };
  if (d?.state === "failed" || d?.state === "canceled")
    return {
      state: "failed",
      message: d.error ?? "The deployment was canceled on Vercel.",
      movedTo: null,
    };
  if (!d && since.getTime() < Date.now() - PICKUP_MS)
    return {
      state: "failed",
      message: "Vercel didn't deploy the commit. Check that the project builds this branch.",
      movedTo: null,
    };
  return { state: "running" };
}

export async function vercelStatus(
  ctx: WorkspaceContext,
  deps: VercelDeps,
  id: string,
): Promise<VercelPublishStatus> {
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  const plan = planForWorkspace(ctx.workspace);
  const [connected, row, push] = await Promise.all([
    account(ctx, deps),
    ctx.repos.publishes.get(project.id, "vercel"),
    ctx.repos.publishes.get(project.id, "github"),
  ]);
  const last = vercelLast.safeParse(row?.last).data;
  const linked = last && "projectId" in last ? last : null;
  // With GitHub, the push is the run and Vercel follows it.
  const source = linked && row?.status === "done" ? push : row;
  let run = source && runView(ctx.repos, source);
  let logs: string[] = [];
  if (source && run?.state === "done" && deps.vercel && connected && last) {
    try {
      const sha = (source.last as z.infer<typeof githubLast> | null)?.sha ?? "";
      const d = linked
        ? await deps.vercel.forCommit(connected, { projectId: linked.projectId, sha })
        : "deploymentId" in last
          ? await deps.vercel.deployment(connected, last.deploymentId)
          : null;
      run = deploymentRun(d, source.updatedAt);
      if (d && run.state !== "done") logs = (await deps.vercel.logs(connected, d.id)).slice(-30);
    } catch (e) {
      if (!(e instanceof VercelError)) throw e;
      const code = e.disconnected ? "DISCONNECTED" : null;
      run = { state: "failed", message: publishErrorMessage(code), movedTo: null };
    }
  }
  return {
    available: deps.vercel !== null,
    connected: connected !== null,
    badge: featureFor(plan, "badge"),
    repository: featureFor(plan, "githubPush") ? await chosenRepository(ctx, push) : null,
    via: linked ? "github" : "direct",
    run,
    logs,
  };
}

export async function publishToVercel(
  ctx: WorkspaceContext,
  deps: VercelDeps,
  id: string,
  input: VercelPublishInput,
): Promise<VercelPublishStatus> {
  requireVerifiedEmail(ctx, "publish");
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  if (!deps.vercel) throw unavailable();
  const connected = await account(ctx, deps);
  if (!connected) throw new ApiFailure("INVALID_INPUT", "Connect Vercel first.", 400);
  if (!(await ctx.repos.revisions.get(project.id, input.revisionId))) throw notFound();
  const { publishes } = ctx.repos;
  const plan = planForWorkspace(ctx.workspace);

  let repository: Awaited<ReturnType<typeof chosenRepository>> = null;
  if (input.via === "github") {
    requireGitHubPro(ctx);
    repository = await chosenRepository(ctx, await publishes.get(project.id, "github"));
    if (!repository)
      throw new ApiFailure("INVALID_INPUT", "Publish to GitHub first, in the GitHub tab.", 400);
  }

  const before = await publishes.get(project.id, "vercel");
  const last = vercelLast.safeParse(before?.last).data;
  // Vercel keeps a linked project and an uploaded one apart, so each has its own name. The name
  // is always new: deploying under an existing one could replace another site of the user.
  const lastRepository = last && "repository" in last ? last.repository : null;
  const same = last !== undefined && lastRepository === (repository?.name ?? null);
  const name = same ? vercelTarget.safeParse(before?.target).data?.project : undefined;
  const target = { project: name ?? newSiteHost(project.name), badge: featureFor(plan, "badge") };
  const run = await publishes.start(
    {
      projectId: project.id,
      provider: "vercel",
      target,
      last: same ? (before?.last ?? null) : null,
      revisionId: input.revisionId,
      acceptedHead: null,
      createdBy: ctx.user.id,
    },
    limitFor(plan, "vercelProjects"),
  );
  if ("busy" in run)
    throw new ApiFailure("RATE_LIMITED", "This project is already being published.", 429);
  if ("limitReached" in run)
    throw new ApiFailure(
      "PLAN_REQUIRED",
      "Your plan's projects on Vercel are in use. Upgrade, or delete a published project.",
      403,
    );

  try {
    if (!repository)
      await deps.queue({ type: "publish", workspaceId: ctx.workspace.id, runId: run.runId });
    else {
      const link = same
        ? null
        : await deps.vercel.linkRepository(connected, {
            project: target.project,
            framework: project.framework,
            repository: repository.name,
          });
      await publishes.finish(run.runId, {
        last: link ? { projectId: link.projectId, repository: repository.name } : (run.last ?? {}),
      });
    }
  } catch (e) {
    const refused = e instanceof VercelError && e.status < 500;
    const error = refused ? (e.disconnected ? "DISCONNECTED" : "VERCEL_REPOSITORY") : "UNAVAILABLE";
    await publishes.finish(run.runId, { error });
    throw new ApiFailure("PUBLISH_UNAVAILABLE", publishErrorMessage(error), refused ? 400 : 503);
  }
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "project.publish_vercel",
    targetType: "project",
    targetId: project.id,
    meta: { project: target.project, via: input.via },
  });
  if (repository)
    await publishToGitHub(ctx, deps, id, {
      revisionId: input.revisionId,
      repoId: repository.id,
      branch: repository.branch,
    });
  return vercelStatus(ctx, deps, id);
}
