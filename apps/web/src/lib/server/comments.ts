import "server-only";
import type { CommentRow, CommentThread, Member, WorkspaceRepos } from "@zerocanvas/db";
import { type EmailMessage, renderCommentEmail } from "@zerocanvas/emails";
import type {
  CommentMember,
  CommentThreadView,
  CommentView,
  commentEditInput,
  commentReplyInput,
  newCommentThreadInput,
} from "@zerocanvas/protocol";
import type { z } from "zod";
import { ApiFailure, notFound } from "./api";

/**
 * Comments (P8-1, PRD F18). Every call resolves the project through the workspace's repos
 * first, so another tenant's project or thread id is a 404, exactly like an unknown id (T1).
 * Bodies are stored and returned as plain text; the editor renders them as text.
 */
export type CommentUser = { id: string; name: string };

export type Notifier = {
  /** The app origin, for links in emails. */
  appUrl: string;
  send: (message: EmailMessage) => Promise<void>;
};

const commentDto = (c: CommentRow): CommentView => ({
  id: c.id,
  authorId: c.authorId,
  authorName: c.authorName,
  guestEmail: c.guestEmail,
  agentClient: c.agentClient,
  body: c.body,
  mentions: c.mentions,
  createdAt: c.createdAt.getTime(),
  editedAt: c.editedAt?.getTime() ?? null,
});

export const threadDto = (t: CommentThread): CommentThreadView => ({
  id: t.id,
  pageId: t.pageId,
  nodeId: t.nodeId,
  breakpoint: t.breakpoint,
  x: t.x,
  y: t.y,
  createdAt: t.createdAt.getTime(),
  updatedAt: t.updatedAt.getTime(),
  resolvedAt: t.resolvedAt?.getTime() ?? null,
  resolvedBy: t.resolvedBy,
  comments: t.comments.map(commentDto),
});

async function projectOf(repos: WorkspaceRepos, projectId: string) {
  const project = await repos.projects.get(projectId);
  if (!project) throw notFound();
  return project;
}

/** Keeps only mentions of real members, once each. */
const validMentions = (ids: string[], members: Member[]) => {
  const known = new Set(members.map((m) => m.id));
  return [...new Set(ids)].filter((id) => known.has(id));
};

const threadMissing = () =>
  new ApiFailure("NOT_FOUND", "That comment doesn't exist anymore. Refresh the list.", 404);

export async function listComments(repos: WorkspaceRepos, projectId: string) {
  await projectOf(repos, projectId);
  const [threads, members] = await Promise.all([
    repos.comments.list(projectId),
    repos.comments.members(),
  ]);
  return {
    threads: threads.map(threadDto),
    members: members.map((m): CommentMember => ({ id: m.id, name: m.name })),
  };
}

/**
 * Emails the people a new comment concerns: everyone it mentions, plus (for replies) everyone
 * already in the thread. Never the author. A failed email never fails the comment.
 */
async function notify(
  notifier: Notifier | null,
  input: {
    projectId: string;
    projectName: string;
    threadId: string;
    author: CommentUser;
    body: string;
    mentions: string[];
    participants: (string | null)[];
    members: Member[];
  },
): Promise<number> {
  if (!notifier) return 0;
  const mentioned = new Set(input.mentions);
  const to = new Set([...input.mentions, ...input.participants]);
  to.delete(input.author.id);
  let sent = 0;
  for (const member of input.members) {
    if (!to.has(member.id)) continue;
    try {
      await notifier.send(
        await renderCommentEmail({
          to: member.email,
          reason: mentioned.has(member.id) ? "mention" : "reply",
          authorName: input.author.name,
          projectName: input.projectName,
          body: input.body,
          url: `${notifier.appUrl}/p/${input.projectId}?comment=${input.threadId}`,
        }),
      );
      sent++;
    } catch (e) {
      // Never log the address or the comment.
      console.error("Comment email failed", {
        threadId: input.threadId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return sent;
}

export async function createThread(
  repos: WorkspaceRepos,
  user: CommentUser,
  projectId: string,
  input: z.infer<typeof newCommentThreadInput>,
  notifier: Notifier | null,
) {
  const project = await projectOf(repos, projectId);
  const members = await repos.comments.members();
  const mentions = validMentions(input.mentions, members);
  const thread = await repos.comments.create({
    projectId,
    pageId: input.pageId,
    nodeId: input.nodeId,
    breakpoint: input.breakpoint,
    x: input.x,
    y: input.y,
    author: user,
    body: input.body,
    mentions,
  });
  if (!thread) throw notFound();
  await notify(notifier, {
    projectId,
    projectName: project.name,
    threadId: thread.id,
    author: user,
    body: input.body,
    mentions,
    participants: [],
    members,
  });
  return { thread: threadDto(thread) };
}

export async function replyToThread(
  repos: WorkspaceRepos,
  user: CommentUser,
  projectId: string,
  threadId: string,
  input: z.infer<typeof commentReplyInput>,
  notifier: Notifier | null,
) {
  const project = await projectOf(repos, projectId);
  const thread = await repos.comments.get(threadId);
  if (!thread || thread.projectId !== projectId) throw threadMissing();
  const members = await repos.comments.members();
  const mentions = validMentions(input.mentions, members);
  const comment = await repos.comments.reply(threadId, {
    projectId,
    author: user,
    body: input.body,
    mentions,
  });
  if (!comment) throw threadMissing();
  await notify(notifier, {
    projectId,
    projectName: project.name,
    threadId,
    author: user,
    body: input.body,
    mentions,
    participants: [thread.createdBy, ...thread.comments.map((c) => c.authorId)],
    members,
  });
  return { comment: commentDto(comment) };
}

export async function setThreadResolved(
  repos: WorkspaceRepos,
  user: CommentUser,
  projectId: string,
  threadId: string,
  resolved: boolean,
) {
  await projectOf(repos, projectId);
  const row = await repos.comments.setResolved(projectId, threadId, resolved ? user.id : null);
  if (!row) throw threadMissing();
  return { resolvedAt: row.resolvedAt?.getTime() ?? null, resolvedBy: row.resolvedBy };
}

export async function editComment(
  repos: WorkspaceRepos,
  user: CommentUser,
  projectId: string,
  threadId: string,
  commentId: string,
  input: z.infer<typeof commentEditInput>,
) {
  await projectOf(repos, projectId);
  const thread = await repos.comments.get(threadId);
  const own = thread?.projectId === projectId && thread.comments.find((c) => c.id === commentId);
  if (!own) throw threadMissing();
  if (own.authorId !== user.id) {
    throw new ApiFailure("NOT_FOUND", "You can only edit your own comments.", 404);
  }
  const mentions = validMentions(input.mentions, await repos.comments.members());
  const row = await repos.comments.edit(commentId, user.id, { body: input.body, mentions });
  if (!row) throw threadMissing();
  return { comment: commentDto(row) };
}

export async function deleteComment(
  repos: WorkspaceRepos,
  user: CommentUser,
  projectId: string,
  threadId: string,
  commentId: string,
) {
  await projectOf(repos, projectId);
  const thread = await repos.comments.get(threadId);
  const own = thread?.projectId === projectId && thread.comments.find((c) => c.id === commentId);
  if (!own || own.authorId !== user.id) {
    throw new ApiFailure("NOT_FOUND", "You can only delete your own comments.", 404);
  }
  const removed = await repos.comments.remove(commentId, user.id);
  if (!removed) throw threadMissing();
  return removed;
}
