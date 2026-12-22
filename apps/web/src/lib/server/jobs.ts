import "server-only";
import type { JobMessage } from "@zerocanvas/protocol";

/** Hands a job to `workers/jobs`. */
export function jobQueue(env: CloudflareEnv) {
  const vars = env as unknown as Record<string, string | undefined>;
  return async (job: JobMessage): Promise<void> => {
    // Queues don't cross `wrangler dev` processes, so locally the jobs worker takes it over HTTP.
    const local = vars.ZEROCANVAS_ENV === "local" && vars.ZEROCANVAS_JOBS_URL;
    if (!local) return void (await env.JOBS.send(job));
    const res = await fetch(new URL("/dev/jobs", local), {
      method: "POST",
      body: JSON.stringify(job),
    });
    if (!res.ok) throw new Error("The jobs worker refused the job");
  };
}
