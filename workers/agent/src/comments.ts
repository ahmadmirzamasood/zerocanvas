import type { CommentSummary } from "@zerocanvas/agent-tools";
import type { WorkspaceRepos } from "@zerocanvas/db";

/**
 * Open comment threads of one project for `get_comments` (P8-1). The repos are bound to the
 * room token's workspace and the project is the token's, so the agent (and MCP) can only read
 * the project it works on. The text stays untrusted: the tool quotes it and the loop wraps
 * every read result in `<project_data>`.
 */
export async function openComments(
  repos: WorkspaceRepos,
  projectId: string,
): Promise<CommentSummary[]> {
  const threads = await repos.comments.list(projectId, { open: true });
  // Only visitors' comments carry an email of their own (client review, P9-3).
  const guest = (c: { guestEmail: string | null }) => (c.guestEmail ? { guest: true } : {});
  return threads.flatMap((t) => {
    const [first, ...rest] = t.comments;
    if (!first) return [];
    return [
      {
        id: t.id,
        nodeId: t.nodeId,
        author: first.authorName,
        ...guest(first),
        text: first.body,
        replies: rest.map((c) => ({
          author: c.authorName,
          ...guest(c),
          text: c.body,
          via: c.agentClient,
        })),
      },
    ];
  });
}
