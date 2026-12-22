import "server-only";
import { githubApp, githubConfig, vercel, vercelConfig } from "@zerocanvas/integrations";
import { getServerContext } from "./context";
import { jobQueue } from "./jobs";
import type { VercelDeps } from "./vercel";

export async function publishDeps(): Promise<VercelDeps> {
  const { env, authEnv } = await getServerContext();
  const vars = env as unknown as Record<string, string | undefined>;
  const github = githubConfig(vars);
  const onVercel = vercelConfig(vars);
  return {
    github: github && githubApp(github),
    vercel: onVercel && vercel(onVercel),
    appUrl: new URL(authEnv.BETTER_AUTH_URL).origin,
    secret: vars.INTEGRATIONS_KEY,
    queue: jobQueue(env),
  };
}
