/**
 * The MCP comment tools (P7-11, ARCHITECTURE §9): an agent may reply to a thread or resolve and
 * reopen one, never start one. Comments live in D1, not in the document, so these run here on
 * the workspace's repos rather than in the agent worker's `TOOLS`. Replies are written as the
 * connected user and marked with the client that wrote them; they don't @mention anyone or send
 * emails, so an injected comment can't make an agent spam the workspace.
 *
 * Comment text is untrusted (SECURITY T8): these tools never echo it back, and `get_comments`,
 * which does, wraps it as project data.
 */
import type { WorkspaceRepos } from "@zerocanvas/db";
import { COMMENT_MAX_CHARS, commentBodySchema } from "@zerocanvas/protocol";
import { z } from "zod";

const threadId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "Use a thread id from get_comments.")
  .describe("Thread id from get_comments (the [id] before each thread)");

// Plain strings here: the SDK turns these into JSON Schema, which can't carry the body's
// transform. The body is checked with the app's own schema in `replyToComment`.
export const replyToCommentInput = z.object({
  threadId,
  body: z
    .string()
    .min(1)
    .max(COMMENT_MAX_CHARS)
    .describe("The reply, plain text. Shown to the team as yours, marked as written by an agent."),
});

export const setCommentResolvedInput = z.object({
  threadId,
  resolved: z.boolean().describe("true resolves the thread; false reopens it"),
});

export type CommentToolResult = { ok: true; text: string } | { ok: false; text: string };

const missing = (id: string): CommentToolResult => ({
  ok: false,
  text: `There's no comment thread ${id} in this project. Use get_comments for thread ids.`,
});

/** The client's self-chosen name, as plain single-line text for the comment's marking. */
export function agentLabel(clientName: string | null | undefined): string {
  let clean = "";
  for (const ch of clientName ?? "") {
    const c = ch.charCodeAt(0);
    clean += c < 32 || c === 127 ? " " : ch;
  }
  clean = clean.replace(/\s+/g, " ").trim();
  return clean.slice(0, 80) || "MCP client";
}

export async function replyToComment(
  repos: WorkspaceRepos,
  input: {
    projectId: string;
    threadId: string;
    body: string;
    author: { id: string; name: string };
    agentClient: string;
  },
): Promise<CommentToolResult> {
  const body = commentBodySchema.safeParse(input.body);
  if (!body.success) return { ok: false, text: body.error.issues[0]?.message ?? "Invalid reply." };
  const thread = await repos.comments.get(input.threadId);
  if (!thread || thread.projectId !== input.projectId) return missing(input.threadId);
  const comment = await repos.comments.reply(input.threadId, {
    projectId: input.projectId,
    author: input.author,
    body: body.data,
    mentions: [],
    agentClient: input.agentClient,
  });
  if (!comment) return missing(input.threadId);
  return { ok: true, text: `Replied to thread ${input.threadId} (comment ${comment.id}).` };
}

export async function setCommentResolved(
  repos: WorkspaceRepos,
  input: { projectId: string; threadId: string; resolved: boolean; userId: string },
): Promise<CommentToolResult> {
  const row = await repos.comments.setResolved(
    input.projectId,
    input.threadId,
    input.resolved ? input.userId : null,
  );
  if (!row) return missing(input.threadId);
  return {
    ok: true,
    text: `${input.resolved ? "Resolved" : "Reopened"} thread ${input.threadId}.`,
  };
}
