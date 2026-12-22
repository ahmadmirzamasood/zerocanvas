/**
 * Account deletion (P10-5, SECURITY T12): deletes every file of a deleted workspace from R2.
 * Files live under `ws/<workspaceId>/` (snapshots, assets, builds). The web app queues this
 * after the workspace's rows are gone; the job refuses while the workspace still exists, so a
 * stray or forged message can't delete a live workspace's files.
 */
export type PurgeBucket = Pick<R2Bucket, "list" | "delete">;

export type PurgeResult = { deleted: number } | { refused: "WORKSPACE_EXISTS" };

const PAGE = 1000;

export async function purgeWorkspaceFiles(
  bucket: PurgeBucket,
  workspaceExists: (workspaceId: string) => Promise<boolean>,
  workspaceId: string,
): Promise<PurgeResult> {
  if (await workspaceExists(workspaceId)) return { refused: "WORKSPACE_EXISTS" };
  return { deleted: await deletePrefix(bucket, `ws/${workspaceId}/`) };
}

/** Deletes every object under `prefix` (which must end in `/`), a page at a time. */
export async function deletePrefix(bucket: PurgeBucket, prefix: string): Promise<number> {
  if (!prefix.endsWith("/")) throw new Error("deletePrefix: the prefix must end in /");
  let deleted = 0;
  // Deleting while listing shifts the pages, so list from the start until nothing is left.
  for (;;) {
    const page = await bucket.list({ prefix, limit: PAGE });
    const keys = page.objects.map((o) => o.key);
    if (keys.length === 0) return deleted;
    await bucket.delete(keys);
    deleted += keys.length;
  }
}
