"use client";

/**
 * The Comments tab (PRD F18, P8-1): open and resolved threads, a composer for a new pin or a
 * page comment, replies with @mentions, resolve/reopen, and edit/delete of your own comments.
 * Comment text is always rendered as plain text.
 */
import type { BreakpointId, ProjectDocument } from "@zerocanvas/model";
import type { CommentAnchor, CommentMember, CommentThreadView } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { cn } from "@zerocanvas/ui/lib/utils";
import {
  BotIcon,
  CheckIcon,
  CornerDownLeftIcon,
  FileTextIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  RotateCcwIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react";
import { type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import {
  type AnchorState,
  bodyParts,
  insertMention,
  mentionAt,
  mentionedIds,
  mentionMatches,
  pinNumbers,
  type ThreadFilter,
  visibleThreads,
} from "./comments.ts";
import type { CommentDraft } from "./host.ts";
import { BREAKPOINT_LABEL } from "./labels.ts";
import { layerLabel } from "./layers-panel.tsx";

export type CommentsPanelProps = {
  doc: ProjectDocument;
  pageId: string;
  me: CommentMember;
  threads: CommentThreadView[];
  members: CommentMember[];
  loading: boolean;
  error: string | null;
  placing: boolean;
  onTogglePlacing: () => void;
  /** The pin being written (placed on the canvas, or a page comment). */
  draft: CommentAnchor | null;
  onDraft: (anchor: CommentAnchor | null) => void;
  activeId: string | null;
  onOpen: (thread: CommentThreadView, anchor: AnchorState) => void;
  onClose: () => void;
  create: (anchor: CommentAnchor, draft: CommentDraft) => Promise<string | null>;
  reply: (threadId: string, draft: CommentDraft) => Promise<string | null>;
  resolve: (threadId: string, resolved: boolean) => Promise<string | null>;
  edit: (threadId: string, commentId: string, draft: CommentDraft) => Promise<string | null>;
  remove: (threadId: string, commentId: string) => Promise<string | null>;
};

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ms).toLocaleDateString();
}

function layerName(doc: ProjectDocument, nodeId: string | null) {
  if (!nodeId) return "the page";
  const n = doc.nodes[nodeId];
  return n ? layerLabel(n) : "a deleted layer";
}

export function CommentsPanel(props: CommentsPanelProps) {
  const [filter, setFilter] = useState<ThreadFilter>("open");
  const numbers = useMemo(() => pinNumbers(props.threads), [props.threads]);
  const visible = useMemo(
    () => visibleThreads(props.doc, props.threads, filter),
    [props.doc, props.threads, filter],
  );
  const active = props.threads.find((t) => t.id === props.activeId) ?? null;
  const openCount = props.threads.filter((t) => t.resolvedAt === null).length;

  return (
    <section aria-label="Comments" className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1.5 border-b px-3 py-2">
        <Button
          size="sm"
          variant={props.placing ? "default" : "outline"}
          aria-pressed={props.placing}
          onClick={props.onTogglePlacing}
          title="Click a layer on the canvas to pin a comment (C)"
        >
          <MessageSquarePlusIcon aria-hidden />
          {props.placing ? "Click the canvas…" : "Add comment"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            props.onDraft({ pageId: props.pageId, nodeId: null, breakpoint: "desktop", x: 0, y: 0 })
          }
        >
          <FileTextIcon aria-hidden />
          On page
        </Button>
      </div>

      {props.draft ? (
        <div className="border-b p-3">
          <p className="mb-1.5 text-xs text-muted-foreground">
            New comment on{" "}
            <strong className="text-foreground">{layerName(props.doc, props.draft.nodeId)}</strong>
            {props.draft.nodeId
              ? ` · ${BREAKPOINT_LABEL[props.draft.breakpoint as BreakpointId]}`
              : null}
          </p>
          <Composer
            label="New comment"
            members={props.members}
            submitLabel="Comment"
            autoFocus
            onCancel={() => props.onDraft(null)}
            onSubmit={async (draft) => {
              const anchor = props.draft;
              if (!anchor) return "The pin is gone.";
              return props.create(anchor, draft);
            }}
          />
        </div>
      ) : null}

      {active ? (
        <ThreadView
          {...props}
          thread={active}
          number={numbers.get(active.id) ?? 0}
          anchor={visible.find((v) => v.thread.id === active.id)?.anchor ?? null}
        />
      ) : (
        <>
          <div role="tablist" aria-label="Show" className="flex gap-1 px-3 pt-2">
            {(["open", "resolved"] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                onClick={() => setFilter(f)}
                className={cn(
                  "rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground",
                  filter === f && "bg-muted text-foreground",
                )}
              >
                {f === "open" ? `Open${openCount ? ` (${openCount})` : ""}` : "Resolved"}
              </button>
            ))}
          </div>
          {props.error ? (
            <p
              role="alert"
              className="mx-3 mt-2 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
            >
              {props.error}
            </p>
          ) : null}
          <ul aria-label="Comment threads" className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {visible.length === 0 && !props.loading ? (
              <li className="px-2 py-6 text-center text-sm text-muted-foreground">
                {filter === "open"
                  ? "No open comments. Click Add comment, then a layer, to start a thread."
                  : "No resolved comments yet."}
              </li>
            ) : null}
            {visible.map(({ thread, anchor }) => {
              const first = thread.comments[0];
              const replies = thread.comments.length - 1;
              const elsewhere = anchor.status === "attached" && anchor.pageId !== props.pageId;
              return (
                <li key={thread.id}>
                  <button
                    type="button"
                    data-testid="comment-thread"
                    onClick={() => props.onOpen(thread, anchor)}
                    className="grid w-full gap-1 rounded-lg px-2 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <PinBadge
                        number={numbers.get(thread.id) ?? 0}
                        resolved={thread.resolvedAt !== null}
                      />
                      <span className="font-medium text-foreground">{first?.authorName}</span>
                      <span>{first ? timeAgo(first.createdAt) : null}</span>
                      {anchor.status === "detached" ? (
                        <span className="ml-auto inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 text-[11px] text-amber-900">
                          <UnlinkIcon className="size-3" aria-hidden />
                          Detached
                        </span>
                      ) : elsewhere ? (
                        <span className="ml-auto text-[11px]">
                          {props.doc.pages.find((p) => p.id === anchor.pageId)?.name}
                        </span>
                      ) : null}
                    </span>
                    <span className="line-clamp-2 break-words">{first?.body}</span>
                    {replies > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {replies} {replies === 1 ? "reply" : "replies"}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

export function PinBadge({ number, resolved }: { number: number; resolved?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid size-4.5 shrink-0 place-items-center rounded-full rounded-bl-none text-[10px] font-semibold tabular-nums text-white",
        resolved ? "bg-zinc-400" : "bg-amber-500",
      )}
    >
      {number}
    </span>
  );
}

function ThreadView(
  props: CommentsPanelProps & {
    thread: CommentThreadView;
    number: number;
    anchor: AnchorState | null;
  },
) {
  const { thread } = props;
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const resolved = thread.resolvedAt !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="comment-thread-view">
      <div className="flex items-center gap-1.5 border-b px-3 py-2 text-xs">
        <button
          type="button"
          onClick={props.onClose}
          className="rounded px-1 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          ← All comments
        </button>
        <span className="ml-auto flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <PinBadge number={props.number} resolved={resolved} />
          <span className="truncate">on {layerName(props.doc, thread.nodeId)}</span>
        </span>
      </div>
      {props.anchor?.status === "detached" ? (
        <p className="mx-3 mt-2 flex items-start gap-1.5 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
          <UnlinkIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {props.anchor.reason === "page"
            ? "Its page was deleted. The thread is kept here."
            : "Its layer was deleted. The thread is kept here; undo the delete to pin it again."}
        </p>
      ) : null}
      <ol
        aria-label="Comments in this thread"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3"
      >
        {thread.comments.map((c) => {
          const mine = c.authorId === props.me.id;
          return (
            <li key={c.id} className="group grid gap-0.5 text-sm" data-testid="comment">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{c.authorName}</span>
                {c.agentClient ? (
                  // An agent wrote this for the author over MCP (P7-11). The name is the
                  // client's own, so it's plain text and clipped.
                  <span
                    data-testid="comment-agent"
                    title={`Written by an agent (${c.agentClient}) connected over MCP`}
                    className="inline-flex max-w-32 items-center gap-0.5 rounded bg-muted px-1 text-[11px] text-foreground"
                  >
                    <BotIcon className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">via {c.agentClient}</span>
                  </span>
                ) : null}
                {c.guestEmail ? (
                  <a
                    href={`mailto:${encodeURIComponent(c.guestEmail)}`}
                    className="truncate underline-offset-2 hover:underline"
                  >
                    {c.guestEmail}
                  </a>
                ) : null}
                <span>{timeAgo(c.createdAt)}</span>
                {c.editedAt ? <span>(edited)</span> : null}
                {mine && editing !== c.id ? (
                  <span className="ml-auto flex gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label="Edit comment"
                      onClick={() => setEditing(c.id)}
                      className="grid size-6 place-items-center rounded hover:bg-muted hover:text-foreground"
                    >
                      <PencilIcon className="size-3.5" aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label="Delete comment"
                      onClick={async () => {
                        const failure = await props.remove(thread.id, c.id);
                        setError(failure);
                        if (!failure && thread.comments.length === 1) props.onClose();
                      }}
                      className="grid size-6 place-items-center rounded hover:bg-muted hover:text-destructive"
                    >
                      <Trash2Icon className="size-3.5" aria-hidden />
                    </button>
                  </span>
                ) : null}
              </div>
              {editing === c.id ? (
                <Composer
                  label="Edit comment"
                  members={props.members}
                  initial={c.body}
                  initialMentions={c.mentions}
                  submitLabel="Save"
                  autoFocus
                  onCancel={() => setEditing(null)}
                  onSubmit={async (draft) => {
                    const failure = await props.edit(thread.id, c.id, draft);
                    if (!failure) setEditing(null);
                    return failure;
                  }}
                />
              ) : (
                <p className="whitespace-pre-wrap break-words" data-testid="comment-body">
                  {bodyParts(c.body, c.mentions, props.members).map((part, i) =>
                    part.mention ? (
                      // biome-ignore lint/suspicious/noArrayIndexKey: parts of one fixed string
                      <span key={i} className="rounded bg-sky-100 px-0.5 font-medium text-sky-900">
                        {part.text}
                      </span>
                    ) : (
                      // biome-ignore lint/suspicious/noArrayIndexKey: parts of one fixed string
                      <span key={i}>{part.text}</span>
                    ),
                  )}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {error ? (
        <p role="alert" className="mx-3 mb-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="grid gap-2 border-t p-3">
        <Composer
          label="Reply"
          members={props.members}
          submitLabel="Reply"
          onSubmit={(draft) => props.reply(thread.id, draft)}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={async () => setError(await props.resolve(thread.id, !resolved))}
        >
          {resolved ? <RotateCcwIcon aria-hidden /> : <CheckIcon aria-hidden />}
          {resolved ? "Reopen" : "Resolve"}
        </Button>
      </div>
    </div>
  );
}

/** A textarea with @mention completion. Cmd/Ctrl+Enter sends. */
function Composer(props: {
  label: string;
  members: CommentMember[];
  submitLabel: string;
  initial?: string;
  initialMentions?: string[];
  autoFocus?: boolean;
  onCancel?: () => void;
  /** Returns an error message, or null when it was saved. */
  onSubmit: (draft: CommentDraft) => Promise<string | null>;
}) {
  const [text, setText] = useState(props.initial ?? "");
  const [picked, setPicked] = useState<CommentMember[]>(() =>
    props.members.filter((m) => props.initialMentions?.includes(m.id)),
  );
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const query = mentionAt(text, caret);
  const matches = query ? mentionMatches(props.members, query.query) : [];
  const suggesting = matches.length > 0;

  const pick = (m: CommentMember) => {
    const next = insertMention(text, caret, m.name);
    setText(next.text);
    setCaret(next.caret);
    setPicked((p) => (p.some((x) => x.id === m.id) ? p : [...p, m]));
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const failure = await props.onSubmit({ body: text, mentions: mentionedIds(text, picked) });
    setBusy(false);
    setError(failure);
    if (!failure) {
      setText("");
      setPicked([]);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggesting) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setIndex((i) => (i + step + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const m = matches[Math.min(index, matches.length - 1)];
        if (m) pick(m);
        return;
      }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
    if (e.key === "Escape" && props.onCancel) {
      e.preventDefault();
      props.onCancel();
    }
  };

  return (
    <form
      className="relative grid gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={ref}
        aria-label={props.label}
        aria-autocomplete="list"
        aria-controls={suggesting ? listId : undefined}
        // biome-ignore lint/a11y/noAutofocus: opened by the user's click on the canvas
        autoFocus={props.autoFocus}
        value={text}
        maxLength={5000}
        placeholder="Write a comment. @ to mention someone."
        onChange={(e) => {
          setText(e.target.value);
          setCaret(e.target.selectionStart);
          setIndex(0);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        className="min-h-16 w-full resize-none rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      />
      {suggesting ? (
        <div
          id={listId}
          role="listbox"
          aria-label="People to mention"
          className="absolute top-full left-0 z-30 mt-1 w-56 rounded-md border bg-popover p-1 text-sm shadow-md"
        >
          {matches.map((m, i) => (
            <div
              key={m.id}
              role="option"
              tabIndex={-1}
              aria-selected={i === index}
              onPointerDown={(e) => {
                e.preventDefault();
                pick(m);
              }}
              className={cn(
                "cursor-pointer rounded-sm px-2 py-1",
                i === index && "bg-accent text-accent-foreground",
              )}
            >
              {m.name}
            </div>
          ))}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        {props.onCancel ? (
          <Button type="button" size="sm" variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={!text.trim() || busy}>
          <CornerDownLeftIcon aria-hidden />
          {props.submitLabel}
        </Button>
      </div>
    </form>
  );
}
