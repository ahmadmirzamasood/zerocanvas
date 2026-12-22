import "server-only";
/**
 * Temporary links (PRD F20, P9-2): one per project, and publishing again keeps its address. The
 * plan decides how many, for how long, and whether they can have a password.
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import { featureFor, LimitError, limitFor, planForWorkspace } from "@zerocanvas/billing";
import { BUILD_STALE_MS } from "@zerocanvas/db";
import {
  buildErrorMessage,
  hashSitePassword,
  type JobMessage,
  newSiteHost,
  siteKey,
  type TempLinkInput,
  type TempLinkStatus,
  writeSite,
} from "@zerocanvas/protocol";
import { ApiFailure, notFound } from "./api";
import { jobQueue } from "./jobs";
import { parseProjectId } from "./projects";
import { requireVerifiedEmail } from "./verified";

/** Unfinished builds per workspace: an abuse limit, not a plan limit. */
const MAX_BUILDS = 2;
const DAY = 24 * 60 * 60_000;

export type SitesDeps = {
  kv: Parameters<typeof writeSite>[0] & { delete(key: string): Promise<void> };
  queue: (job: JobMessage) => Promise<void>;
  /** Where links live, e.g. `https://*.zerocanvas.site`. */
  sitesUrl: string | undefined;
};

export function sitesDeps(env: CloudflareEnv): SitesDeps {
  const vars = env as unknown as Record<string, string | undefined>;
  return {
    kv: env.CONFIG,
    sitesUrl: vars.ZEROCANVAS_SITES_URL,
    queue: jobQueue(env),
  };
}

async function projectOf(ctx: WorkspaceContext, id: string) {
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  return project;
}

export async function tempLinkStatus(
  ctx: WorkspaceContext,
  deps: SitesDeps,
  id: string,
): Promise<TempLinkStatus> {
  const project = await projectOf(ctx, id);
  const plan = planForWorkspace(ctx.workspace);
  const limits = {
    maxDays: limitFor(plan, "tempLinkMaxDays"),
    password: featureFor(plan, "tempLinkPassword"),
    review: featureFor(plan, "clientReview"),
  };
  const link = await ctx.repos.tempLinks.get(project.id);
  if (!link || !deps.sitesUrl || link.expiresAt.getTime() <= Date.now())
    return { link: null, plan: limits };
  const build = link.nextBuildId ? await ctx.repos.builds.get(link.nextBuildId) : null;
  const lost =
    !build || (build.status !== "ready" && build.createdAt.getTime() < Date.now() - BUILD_STALE_MS);
  return {
    link: {
      url: deps.sitesUrl.replace("*", link.host),
      expiresAt: link.expiresAt.toISOString(),
      hasPassword: link.passwordHash !== null,
      review: link.reviewKey !== null,
      approved:
        link.approvedBy && link.approvedAt
          ? { by: link.approvedBy, at: link.approvedAt.toISOString() }
          : null,
      live: link.buildId !== null,
      build:
        build?.status === "ready" && link.buildId === build.id
          ? { status: "ready" }
          : lost || build?.status === "failed"
            ? {
                status: "failed",
                message: buildErrorMessage(lost ? "UNAVAILABLE" : (build?.error ?? null)),
              }
            : { status: "building" },
    },
    plan: limits,
  };
}

export async function publishTempLink(
  ctx: WorkspaceContext,
  deps: SitesDeps,
  id: string,
  input: TempLinkInput,
): Promise<TempLinkStatus> {
  requireVerifiedEmail(ctx, "publish");
  const project = await projectOf(ctx, id);
  const unavailable = () =>
    new ApiFailure(
      "PUBLISH_UNAVAILABLE",
      "Temporary links aren't working right now. Try again in a few minutes.",
      503,
    );
  if (!deps.sitesUrl) throw unavailable();

  const plan = planForWorkspace(ctx.workspace);
  const maxDays = limitFor(plan, "tempLinkMaxDays");
  if (input.days > maxDays)
    throw new ApiFailure(
      "LIMIT_REACHED",
      `Temporary links last up to ${maxDays} days on your plan.`,
      403,
      { plan, limit: "tempLinkMaxDays", max: maxDays },
    );
  if (input.password && !featureFor(plan, "tempLinkPassword"))
    throw new ApiFailure("PLAN_REQUIRED", "Passwords on temporary links are part of Pro.", 403);
  if (input.review && !featureFor(plan, "clientReview"))
    throw new ApiFailure("PLAN_REQUIRED", "Comments from visitors are part of Pro.", 403);
  if (!(await ctx.repos.revisions.get(project.id, input.revisionId))) throw notFound();

  const current = await ctx.repos.tempLinks.get(project.id);
  const build = await ctx.repos.builds.create(
    { projectId: project.id, revisionId: input.revisionId, createdBy: ctx.user.id },
    MAX_BUILDS,
  );
  if ("busy" in build)
    throw new ApiFailure(
      "RATE_LIMITED",
      "Other sites in this workspace are still building. Try again in a minute.",
      429,
    );
  const link = await ctx.repos.tempLinks.save(
    {
      projectId: project.id,
      host: newSiteHost(project.name),
      nextBuildId: build.id,
      passwordHash:
        input.password === undefined
          ? (current?.passwordHash ?? null)
          : input.password && (await hashSitePassword(input.password)),
      reviewKey: input.review ? (current?.reviewKey ?? crypto.randomUUID()) : null,
      badge: featureFor(plan, "badge"),
      expiresAt: new Date(Date.now() + input.days * DAY),
    },
    limitFor(plan, "activeTempLinks"),
  );
  if ("limitReached" in link) {
    await ctx.repos.builds.finish(build.id, { error: "UNAVAILABLE" });
    const max = limitFor(plan, "activeTempLinks");
    const { message } = new LimitError(plan, "activeTempLinks", max, max);
    throw new ApiFailure("LIMIT_REACHED", message, 403, { plan, limit: "activeTempLinks", max });
  }
  try {
    // A new password or date applies to the version that is online now, before the build ends.
    await writeSite(deps.kv, link);
    await deps.queue({ type: "build", workspaceId: ctx.workspace.id, buildId: build.id });
  } catch {
    await ctx.repos.builds.finish(build.id, { error: "UNAVAILABLE" });
    throw unavailable();
  }
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "project.temp_link",
    targetType: "project",
    targetId: project.id,
    meta: { days: input.days, password: link.passwordHash !== null },
  });
  return tempLinkStatus(ctx, deps, id);
}

/** Takes the link offline. Also runs when its project is deleted. */
export async function removeTempLink(
  ctx: WorkspaceContext,
  deps: Pick<SitesDeps, "kv">,
  id: string,
): Promise<void> {
  const link = await ctx.repos.tempLinks.get(parseProjectId(id));
  if (!link) return;
  // Offline first: if the second step fails, the link is still listed and can be removed again.
  await deps.kv.delete(siteKey(link.host));
  await ctx.repos.tempLinks.remove(link.projectId);
  await ctx.repos.audit.record({
    actorUserId: ctx.user.id,
    action: "project.temp_link_remove",
    targetType: "project",
    targetId: link.projectId,
  });
}
