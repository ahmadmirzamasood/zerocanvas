/** Puts a finished build live on its project's temporary link (P9-2). */
import type { WorkspaceRepos } from "@zerocanvas/db";
import { writeSite } from "@zerocanvas/protocol";

/** Safe to repeat: a retried message writes the same record. */
export async function goLive(
  repos: WorkspaceRepos,
  kv: Parameters<typeof writeSite>[0],
  buildId: string,
): Promise<void> {
  if ((await repos.builds.get(buildId))?.status !== "ready") return;
  const link = await repos.tempLinks.activate(buildId);
  if (link) await writeSite(kv, link);
}
