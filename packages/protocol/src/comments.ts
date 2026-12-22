/**
 * Comments on the wire (P8-1, PRD F18). Bodies are plain text: the app renders them as text,
 * the agent reads them as untrusted data. Mentions are workspace member ids; the server keeps
 * only ids of real members.
 */
import { z } from "zod";

export const COMMENT_MAX_CHARS = 5000;
export const COMMENT_MAX_MENTIONS = 20;

/** C0 controls and DEL, except tab (9) and newline (10). */
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10) || c === 127) return true;
  }
  return false;
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Trimmed, 1–5000 characters, no control characters other than newlines and tabs. */
export const commentBodySchema = z
  .string()
  .transform((s) => s.replace(/\r\n?/g, "\n").trim())
  .pipe(
    z
      .string()
      .min(1, "Write a comment first.")
      .max(COMMENT_MAX_CHARS, `Keep comments under ${COMMENT_MAX_CHARS} characters.`)
      .refine((s) => !hasControlChars(s), "Remove control characters."),
  );

const mentions = z.array(id).max(COMMENT_MAX_MENTIONS).default([]);

/** Where a thread is pinned: a layer (or the whole page when `nodeId` is null), 0–1 offsets. */
export const commentAnchorSchema = z.strictObject({
  pageId: id,
  nodeId: id.nullable(),
  breakpoint: z.enum(["desktop", "tablet", "mobile"]),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export type CommentAnchor = z.infer<typeof commentAnchorSchema>;

export const newCommentThreadInput = commentAnchorSchema.extend({
  body: commentBodySchema,
  mentions,
});

export const commentReplyInput = z.strictObject({ body: commentBodySchema, mentions });
export const commentEditInput = commentReplyInput;
export const commentThreadPatch = z.strictObject({ resolved: z.boolean() });

/** One comment as the app returns it. */
export type CommentView = {
  id: string;
  authorId: string | null;
  authorName: string;
  /** Set when a visitor of a temporary link wrote it. */
  guestEmail: string | null;
  /**
   * The MCP client that wrote it for the author (P7-11), as the client named itself; null when
   * the author wrote it. Untrusted text: render it as text.
   */
  agentClient: string | null;
  body: string;
  mentions: string[];
  createdAt: number;
  editedAt: number | null;
};

export type CommentThreadView = CommentAnchor & {
  id: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  comments: CommentView[];
};

export type CommentMember = { id: string; name: string };
