"use client";

/**
 * Main-thread side of the compile worker. One worker serves every channel. While a compile
 * is running, newer documents for the same channel replace each other and only the newest
 * is sent next, so a burst of edits costs one extra compile, not one per edit.
 *
 * Drafts (a value still being typed or dragged) can arrive faster than they compile for as long
 * as the drag lasts, so their results show even when a newer draft is queued; otherwise the
 * canvas would stand still until the pointer stops.
 *
 * Replies come back in order and each carries a diff against the worker's previous files
 * for that channel, so every successful reply is applied, even when a newer one is queued.
 */
import type { CompileOutput } from "@zerocanvas/compiler-wasm";
import type { ProjectDocument } from "@zerocanvas/model";
import { applyDiff, type CompileReply, type CompileRequest } from "./compile-diff.ts";

/** `draft`: compiled from a value that is still changing, not from the saved document. */
export type ChannelResult = { draft: boolean } & (
  | { ok: true; output: CompileOutput; doc: ProjectDocument; ms: number }
  | { ok: false; message: string }
);

type Channel = {
  seq: number;
  busy: boolean;
  queued: { doc: ProjectDocument; draft: boolean } | null;
  sent: { doc: ProjectDocument; draft: boolean } | null;
  files: Record<string, string> | null;
  listeners: Set<(r: ChannelResult) => void>;
  /** The newest result shown, handed to a listener that subscribes later. */
  last: ChannelResult | null;
};

let worker: Worker | null = null;
const channels = new Map<string, Channel>();

function channelFor(name: string): Channel {
  let c = channels.get(name);
  if (!c) {
    c = {
      seq: 0,
      busy: false,
      queued: null,
      sent: null,
      files: null,
      listeners: new Set(),
      last: null,
    };
    channels.set(name, c);
  }
  return c;
}

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL("./compile.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<CompileReply>) => onReply(e.data);
  worker = w;
  return w;
}

function onReply(reply: CompileReply) {
  const c = channelFor(reply.channel);
  c.busy = false;
  if (reply.ok) {
    c.files = applyDiff(c.files, reply.diff);
    // Only the newest document's result is shown; an older one would flash stale code.
    if (c.sent && (!c.queued || c.queued.draft))
      publish(c, {
        ok: true,
        output: { ...reply.rest, files: c.files },
        ...c.sent,
        ms: reply.ms,
      });
  } else if (!c.queued) {
    publish(c, { ok: false, message: reply.message, draft: c.sent?.draft ?? false });
  }
  const next = c.queued;
  c.queued = null;
  if (next) send(reply.channel, c, next);
}

function publish(c: Channel, r: ChannelResult) {
  c.last = r;
  for (const listener of c.listeners) listener(r);
}

function send(name: string, c: Channel, next: { doc: ProjectDocument; draft: boolean }) {
  c.busy = true;
  c.sent = next;
  c.seq += 1;
  const req: CompileRequest = { channel: name, seq: c.seq, doc: next.doc };
  getWorker().postMessage(req);
}

/** Compiles `doc` on `channel`; the result goes to the channel's listeners. */
export function requestCompile(
  name: string,
  doc: ProjectDocument,
  { draft = false }: { draft?: boolean } = {},
): void {
  const c = channelFor(name);
  if (c.busy) {
    c.queued = { doc, draft };
    return;
  }
  if (doc === c.sent?.doc && c.last) {
    c.sent = { doc, draft };
    publish(c, { ...c.last, draft });
    return;
  }
  send(name, c, { doc, draft });
}

export function listenCompile(name: string, listener: (r: ChannelResult) => void): () => void {
  const c = channelFor(name);
  c.listeners.add(listener);
  if (c.last) listener(c.last);
  return () => {
    c.listeners.delete(listener);
  };
}

export function workersAvailable(): boolean {
  return typeof Worker !== "undefined";
}
