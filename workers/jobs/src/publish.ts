/**
 * The publish job (PRD F20, F21): a saved version of the project → generated code → the user's
 * GitHub repository or Vercel account. It only runs after a click in the Publish dialog.
 */
import type { Publish } from "@zerocanvas/db";
import {
  type githubApp,
  type VercelAccount,
  VercelError,
  type vercel,
} from "@zerocanvas/integrations";
import { githubLast, githubTarget, vercelLast, vercelTarget } from "@zerocanvas/protocol";
import { withBadge } from "./badge.ts";
import { type BuildDeps, BuildFailed, generate } from "./build.ts";

/** Everything is in memory at once, and a Worker has 128 MB. */
const MAX_ASSETS = 50 * 1024 * 1024;

export type PublishDeps = Omit<BuildDeps, "sandbox" | "sized"> & {
  /** Null where the GitHub App isn't set up. */
  github: Pick<ReturnType<typeof githubApp>, "push"> | null;
  vercel: Pick<ReturnType<typeof vercel>, "deploy" | "forCommit" | "deployCommit"> | null;
  /** Null when the workspace disconnected Vercel. */
  vercelAccount: () => Promise<VercelAccount | null>;
};

/** Throws when our side failed: the run is back in the queue and should be retried. */
export async function runPublish(deps: PublishDeps, runId: string): Promise<void> {
  const { publishes } = deps.repos;
  const run = await publishes.claim(runId);
  if (!run) return;
  try {
    await publishes.finish(
      runId,
      await (run.provider === "github" ? toGitHub : toVercel)(deps, run),
    );
  } catch (e) {
    const code = failureCode(e);
    if (code) return publishes.finish(runId, { error: code });
    await publishes.release(runId);
    throw e;
  }
}

/** What the user can do something about; null for a failure worth retrying. */
function failureCode(e: unknown): string | null {
  if (e instanceof BuildFailed) return e.code;
  if (!(e instanceof VercelError)) return null;
  if (e.disconnected) return "DISCONNECTED";
  return e.status < 500 && e.status !== 429 ? "VERCEL_REFUSED" : null;
}

type Outcome = Parameters<PublishDeps["repos"]["publishes"]["finish"]>[1];

async function sourceFiles(deps: PublishDeps, run: Publish) {
  const { project, code, assets } = await generate(deps, run);
  if (assets.reduce((sum, a) => sum + a.size, 0) > MAX_ASSETS)
    throw new BuildFailed("OUTPUT_TOO_LARGE");
  const images: Record<string, Uint8Array> = {};
  for (const asset of assets)
    images[asset.path] = new Uint8Array(await new Response(await asset.body()).arrayBuffer());
  return { project, code, images };
}

async function toGitHub(deps: PublishDeps, run: Publish): Promise<Outcome> {
  if (!deps.github) throw new Error("The GitHub App isn't set up");
  // Disconnecting also stops a run that was waiting.
  if (!(await deps.repos.integrations.get("github"))) return { error: "DISCONNECTED" };
  const { code, images } = await sourceFiles(deps, run);
  const target = githubTarget.parse(run.target);
  const result = await deps.github.push({
    ...target,
    message: "Publish from ZeroCanvas",
    files: { ...code, ...images },
    last: run.last && githubLast.parse(run.last),
    acceptedHead: run.acceptedHead ?? undefined,
  });
  if (!result.ok)
    return {
      error: result.code,
      movedTo: result.code === "BRANCH_MOVED" ? result.head : undefined,
    };
  const { sha, url, paths } = result;
  if (!result.changed)
    await deployUnchanged(deps, run, target.branch, sha).catch((e) => {
      // The push itself worked. The Vercel tab shows what's wrong there.
      if (!(e instanceof VercelError)) throw e;
    });
  return { last: { sha, url, paths } };
}

/** Vercel deploys new commits by itself, but not one from before the repository was linked. */
async function deployUnchanged(deps: PublishDeps, run: Publish, branch: string, sha: string) {
  const linked = vercelLast.safeParse(
    (await deps.repos.publishes.get(run.projectId, "vercel"))?.last,
  ).data;
  if (!deps.vercel || !linked || !("projectId" in linked)) return;
  const account = await deps.vercelAccount();
  if (!account || (await deps.vercel.forCommit(account, { ...linked, sha }))) return;
  await deps.vercel.deployCommit(account, { ...linked, branch, sha });
}

async function toVercel(deps: PublishDeps, run: Publish): Promise<Outcome> {
  if (!deps.vercel) throw new Error("The Vercel integration isn't set up");
  const account = await deps.vercelAccount();
  if (!account) return { error: "DISCONNECTED" };
  const { project, code, images } = await sourceFiles(deps, run);
  const target = vercelTarget.parse(run.target);
  const deployment = await deps.vercel.deploy(account, {
    project: target.project,
    framework: project.framework,
    files: { ...(target.badge ? withBadge(code) : code), ...images },
  });
  return { last: { deploymentId: deployment.id } };
}
