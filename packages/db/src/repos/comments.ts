import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../client.ts";
import { uuidv7 } from "../ids.ts";
import { comments, commentThreads, projects, users, workspaceMembers } from "../schema/index.ts";

export type CommentThreadRow = typeof commentThreads.$inferSelect;
export type CommentRow = typeof comments.$inferSelect;
export type CommentThread = CommentThreadRow & { comments: CommentRow[] };
export type CommentBreakpoint = CommentThreadRow["breakpoint"];
export type Member = { id: string; name: string; email: string };

export type NewThread = {
  projectId: string;
  pageId: string;
  nodeId: string | null;
  breakpoint: CommentBreakpoint;
  x: number;
  y: number;
  /** A member, or a visitor of a temporary link (no id, with an email). */
  author: { id: string; name: string } | { id: null; name: string; email: string };
  body: string;
  mentions: string[];
};

/**
 * Comment threads of one workspace's projects (P8-1). Every statement filters on
 * `workspaceId`, and writes check the project or thread belongs to it first, so an id from
 * another tenant behaves exactly like an unknown id.
 */
export function commentsRepo(db: Db, workspaceId: string) {
  const threadOf = (id: string) =>
    and(eq(commentThreads.workspaceId, workspaceId), eq(commentThreads.id, id));

  async function liveProject(projectId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          eq(projects.id, projectId),
          isNull(projects.deletedAt),
        ),
      );
    return Boolean(row);
  }

  async function withComments(threads: CommentThreadRow[]): Promise<CommentThread[]> {
    if (!threads.length) return [];
    const rows = await db
      .select()
      .from(comments)
      .where(
        and(
          eq(comments.workspaceId, workspaceId),
          inArray(
            comments.threadId,
            threads.map((t) => t.id),
          ),
        ),
      )
      .orderBy(asc(comments.createdAt), asc(comments.id));
    const byThread = new Map<string, CommentRow[]>();
    for (const row of rows) {
      const list = byThread.get(row.threadId) ?? [];
      list.push(row);
      byThread.set(row.threadId, list);
    }
    return threads.map((t) => ({ ...t, comments: byThread.get(t.id) ?? [] }));
  }

  return {
    /** Everyone who can be mentioned: the workspace's members. */
    async members(): Promise<Member[]> {
      return db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(eq(workspaceMembers.workspaceId, workspaceId))
        .orderBy(asc(users.name));
    },

    /** A project's threads, most recently active first, each with its comments in order. */
    async list(projectId: string, options: { open?: boolean } = {}): Promise<CommentThread[]> {
      const threads = await db
        .select()
        .from(commentThreads)
        .where(
          and(
            eq(commentThreads.workspaceId, workspaceId),
            eq(commentThreads.projectId, projectId),
            options.open ? isNull(commentThreads.resolvedAt) : undefined,
          ),
        )
        .orderBy(desc(commentThreads.updatedAt), desc(commentThreads.id))
        .limit(500);
      return withComments(threads);
    },

    async get(threadId: string): Promise<CommentThread | null> {
      const [thread] = await db.select().from(commentThreads).where(threadOf(threadId));
      return thread ? ((await withComments([thread]))[0] ?? null) : null;
    },

    /** Starts a thread with its first comment; null if the project isn't this workspace's. */
    async create(input: NewThread, now = new Date()): Promise<CommentThread | null> {
      if (!(await liveProject(input.projectId))) return null;
      const threadId = uuidv7(now.getTime());
      const thread: CommentThreadRow = {
        id: threadId,
        workspaceId,
        projectId: input.projectId,
        pageId: input.pageId,
        nodeId: input.nodeId,
        breakpoint: input.breakpoint,
        x: input.x,
        y: input.y,
        createdBy: input.author.id,
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        resolvedBy: null,
      };
      const comment: CommentRow = {
        id: uuidv7(now.getTime()),
        workspaceId,
        threadId,
        authorId: input.author.id,
        authorName: input.author.name,
        guestEmail: "email" in input.author ? input.author.email : null,
        agentClient: null,
        body: input.body,
        mentions: input.mentions,
        createdAt: now,
        editedAt: null,
      };
      await db.batch([
        db.insert(commentThreads).values(thread),
        db.insert(comments).values(comment),
      ]);
      return { ...thread, comments: [comment] };
    },

    /** Adds a reply; null if the thread isn't in this workspace (or its project is gone). */
    async reply(
      threadId: string,
      input: {
        projectId: string;
        author: { id: string; name: string };
        body: string;
        mentions: string[];
        /** Set when an MCP client wrote it for the author (P7-11). */
        agentClient?: string | null;
      },
      now = new Date(),
    ): Promise<CommentRow | null> {
      const [thread] = await db
        .select({ projectId: commentThreads.projectId })
        .from(commentThreads)
        .where(threadOf(threadId));
      if (!thread || thread.projectId !== input.projectId) return null;
      if (!(await liveProject(thread.projectId))) return null;
      const comment: CommentRow = {
        id: uuidv7(now.getTime()),
        workspaceId,
        threadId,
        authorId: input.author.id,
        authorName: input.author.name,
        body: input.body,
        mentions: input.mentions,
        createdAt: now,
        guestEmail: null,
        agentClient: input.agentClient ?? null,
        editedAt: null,
      };
      await db.batch([
        db.insert(comments).values(comment),
        db.update(commentThreads).set({ updatedAt: now }).where(threadOf(threadId)),
      ]);
      return comment;
    },

    /** Resolves (with the user) or reopens (null) a thread of `projectId`. */
    async setResolved(
      projectId: string,
      threadId: string,
      by: string | null,
      now = new Date(),
    ): Promise<CommentThreadRow | null> {
      const rows = await db
        .update(commentThreads)
        .set(
          by
            ? { resolvedAt: now, resolvedBy: by, updatedAt: now }
            : { resolvedAt: null, resolvedBy: null, updatedAt: now },
        )
        .where(and(threadOf(threadId), eq(commentThreads.projectId, projectId)))
        .returning();
      return rows[0] ?? null;
    },

    /** Edits a comment; only its author may. */
    async edit(
      commentId: string,
      authorId: string,
      input: { body: string; mentions: string[] },
      now = new Date(),
    ): Promise<CommentRow | null> {
      const rows = await db
        .update(comments)
        .set({ body: input.body, mentions: input.mentions, editedAt: now })
        .where(
          and(
            eq(comments.workspaceId, workspaceId),
            eq(comments.id, commentId),
            eq(comments.authorId, authorId),
          ),
        )
        .returning();
      return rows[0] ?? null;
    },

    /**
     * Deletes a comment (author only). The thread goes too when it was the last one, since a
     * thread without comments has nothing to show. Returns what was removed.
     */
    async remove(
      commentId: string,
      authorId: string,
    ): Promise<{ threadId: string; threadRemoved: boolean } | null> {
      const [row] = await db
        .delete(comments)
        .where(
          and(
            eq(comments.workspaceId, workspaceId),
            eq(comments.id, commentId),
            eq(comments.authorId, authorId),
          ),
        )
        .returning({ threadId: comments.threadId });
      if (!row) return null;
      const [left] = await db
        .select({ id: comments.id })
        .from(comments)
        .where(and(eq(comments.workspaceId, workspaceId), eq(comments.threadId, row.threadId)))
        .limit(1);
      if (!left) await db.delete(commentThreads).where(threadOf(row.threadId));
      return { threadId: row.threadId, threadRemoved: !left };
    },
  };
}
