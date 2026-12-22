import "server-only";
/**
 * Publishing to GitHub (PRD F21, P9-4, Pro). Connecting signs the user in to GitHub once and keeps
 * the list of repositories they can push to; no GitHub credential is stored. Repositories come
 * from that list, never from the browser.
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import { featureFor, planForWorkspace } from "@zerocanvas/billing";
import { type githubApp, sealSecret } from "@zerocanvas/integrations";
import {
  type GitHubPublishInput,
  type GitHubPublishStatus,
  githubTarget,
  type JobMessage,
  publishErrorMessage,
} from "@zerocanvas/protocol";
import { z } from "zod";
import { ApiFailure, notFound } from "./api";
import { parseProjectId } from "./projects";
import { b64u, cookie, pending, random, redirect, runView } from "./publishing";
import { requireVerifiedEmail } from "./verified";

type GitHub = ReturnType<typeof githubApp>;

const metaSchema = z.object({
  login: z.string(),
  repos: z.array(
    z.object({
      id: z.number(),
      installationId: z.number(),
      fullName: z.string(),
      defaultBranch: z.string(),
    }),
  ),
});

const unavailable = () =>
  new ApiFailure("INTEGRATION_UNAVAILABLE", "GitHub isn't set up on this server yet.", 503);

export function requireGitHubPro(ctx: WorkspaceContext) {
  if (!featureFor(planForWorkspace(ctx.workspace), "githubPush"))
    throw new ApiFailure("PLAN_REQUIRED", "Publishing to GitHub is part of Pro.", 403);
}

export async function githubAccount(ctx: WorkspaceContext) {
  const row = await ctx.repos.integrations.get("github");
  return row ? (metaSchema.safeParse(row.meta).data ?? null) : null;
}

export type GitHubDeps = {
  github: GitHub | null;
  appUrl: string;
  /** `INTEGRATIONS_KEY`. */
  secret: string | undefined;
  queue: (job: JobMessage) => Promise<void>;
};

const callbackUrl = (appUrl: string) => `${appUrl}/api/integrations/github/callback`;

/** Sends the user to GitHub. GitHub also opens this after an install, without a project. */
export async function connectGitHub(
  ctx: WorkspaceContext,
  deps: GitHubDeps,
  request: Request,
): Promise<Response> {
  if (!deps.github) throw unavailable();
  requireGitHubPro(ctx);
  const query = new URL(request.url).searchParams;
  const id = query.get("project") ?? pending(request, deps.appUrl, "github")?.[2];
  // Installed from GitHub's own pages: there is no project to go back to.
  if (!id) return redirect(`${deps.appUrl}/`, cookie(deps.appUrl, "github", "", 0));
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  const [state, verifier] = [random(), random()];
  const next = cookie(deps.appUrl, "github", `${state}.${verifier}.${project.id}`, 900);
  // To choose other repositories; GitHub then opens this again, without a query.
  if (query.has("choose")) return redirect(deps.github.installUrl, next);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return redirect(
    deps.github.authorizeUrl({
      state,
      redirectUri: callbackUrl(deps.appUrl),
      challenge: b64u(new Uint8Array(digest)),
    }),
    next,
  );
}

/** GitHub sends the user back here. */
export async function finishGitHub(
  ctx: WorkspaceContext,
  deps: GitHubDeps,
  request: Request,
): Promise<Response> {
  if (!deps.github || !deps.secret) throw unavailable();
  requireGitHubPro(ctx);
  const query = new URL(request.url).searchParams;
  const [state, verifier = "", projectId = ""] = pending(request, deps.appUrl, "github") ?? [];
  const back = `${deps.appUrl}/${projectId && `p/${parseProjectId(projectId)}?publish=github`}`;
  const done = cookie(deps.appUrl, "github", "", 0);
  // Expired, or not started here: the dialog offers to connect again.
  if (!state || query.get("state") !== state) return redirect(back, done);
  const code = query.get("code");
  const connected =
    code && (await deps.github.connect({ code, verifier, redirectUri: callbackUrl(deps.appUrl) }));
  // They said no on GitHub, or the code was already used.
  if (!connected) return redirect(back, done);
  // Nothing to publish to yet: they choose the repositories, and GitHub returns them to `connect`.
  if (!connected.repos.length)
    return redirect(
      deps.github.installUrl,
      cookie(deps.appUrl, "github", `${state}.${verifier}.${projectId}`, 900),
    );
  const repos = connected.repos.map(({ id, installationId, fullName, defaultBranch }) => ({
    id,
    installationId,
    fullName,
    defaultBranch,
  }));
  await ctx.repos.integrations.put("github", {
    encryptedToken: await sealSecret(connected.login, deps.secret, {
      workspaceId: ctx.workspace.id,
      provider: "github",
    }),
    meta: { login: connected.login, repos },
  });
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "integration.connect",
    targetType: "integration",
    targetId: "github",
  });
  return redirect(back, done);
}

export async function disconnectGitHub(ctx: WorkspaceContext): Promise<void> {
  if (await ctx.repos.integrations.remove("github"))
    await ctx.repos.audit.record({
      actorUserId: ctx.user.id,
      action: "integration.disconnect",
      targetType: "integration",
      targetId: "github",
    });
}

export async function githubStatus(
  ctx: WorkspaceContext,
  github: GitHub | null,
  id: string,
): Promise<GitHubPublishStatus> {
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  const [connected, run] = await Promise.all([
    githubAccount(ctx),
    ctx.repos.publishes.get(project.id, "github"),
  ]);
  const target = githubTarget.safeParse(run?.target).data;
  return {
    allowed: featureFor(planForWorkspace(ctx.workspace), "githubPush"),
    available: github !== null,
    account: connected && {
      login: connected.login,
      repos: connected.repos.map((r) => ({
        id: r.id,
        name: r.fullName,
        branch: r.defaultBranch,
      })),
    },
    target: target ? { repoId: target.repo.id, branch: target.branch } : null,
    run: run && runView(ctx.repos, run),
  };
}

export async function publishToGitHub(
  ctx: WorkspaceContext,
  deps: Pick<GitHubDeps, "github" | "queue">,
  id: string,
  input: GitHubPublishInput,
): Promise<GitHubPublishStatus> {
  requireVerifiedEmail(ctx, "publish");
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  requireGitHubPro(ctx);
  if (!deps.github) throw unavailable();
  const connected = await githubAccount(ctx);
  const repo = connected?.repos.find((r) => r.id === input.repoId);
  if (!connected || !repo)
    throw new ApiFailure("INVALID_INPUT", "Choose a repository from the list.", 400);
  if (!(await ctx.repos.revisions.get(project.id, input.revisionId))) throw notFound();

  const before = await ctx.repos.publishes.get(project.id, "github");
  const old = githubTarget.safeParse(before?.target).data;
  const same = old?.repo.id === repo.id && old.branch === input.branch;
  const run = await ctx.repos.publishes.start({
    projectId: project.id,
    provider: "github",
    target: {
      repo: { id: repo.id, installationId: repo.installationId },
      login: connected.login,
      branch: input.branch,
    },
    last: same ? (before?.last ?? null) : null,
    revisionId: input.revisionId,
    acceptedHead: input.acceptedHead ?? null,
    createdBy: ctx.user.id,
  });
  if (!("runId" in run))
    throw new ApiFailure("RATE_LIMITED", "This project is already being published.", 429);
  try {
    await deps.queue({ type: "publish", workspaceId: ctx.workspace.id, runId: run.runId });
  } catch {
    await ctx.repos.publishes.finish(run.runId, { error: "UNAVAILABLE" });
    throw new ApiFailure("PUBLISH_UNAVAILABLE", publishErrorMessage(null), 503);
  }
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "project.publish_github",
    targetType: "project",
    targetId: project.id,
    meta: { repo: repo.fullName, branch: input.branch },
  });
  return githubStatus(ctx, deps.github, id);
}
