"use client";

/**
 * Compiles the document in the browser so the canvas uses the compiler's own CSS
 * (ARCHITECTURE §6.1 "Parity"), and Code View shows the same output. The compile runs in a
 * Web Worker (ARCHITECTURE §6.3).
 */
import type { CompileOutput, Span } from "@zerocanvas/compiler-wasm";
import type { ProjectDocument } from "@zerocanvas/model";
import { type CompiledCss, fontFamilies } from "@zerocanvas/renderer";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { listenCompile, requestCompile, workersAvailable } from "./compile-client.ts";

/**
 * The compiler's CSS plus each layer's code class (PRD F27), read from its output, and the
 * generated files and spans for Code View.
 */
export type Compiled = CompiledCss & {
  /** The document this was compiled from: with a draft, not the one on the screen yet. */
  source: ProjectDocument;
  /** Compiled from a value that is still changing (`draft.ts`). */
  draft: boolean;
  classes: ReadonlyMap<string, string>;
  files: Readonly<Record<string, string>>;
  spans: readonly Span[];
};

export type CompileState =
  | { status: "loading" }
  | { status: "ready"; output: Compiled }
  | { status: "error"; message: string; output: Compiled | null };

/**
 * The newest good output, drafts included. Drafts change many times a second and only what
 * draws the canvas needs them, so they are kept outside React's state: a component that calls
 * `useLive` renders again for each one, and the rest of the editor doesn't (P11-31).
 */
export type LiveOutput = {
  get: () => Compiled | null;
  subscribe: (listener: () => void) => () => void;
};

/** How often the frames that aren't being edited show a value that is changing (ms). */
export const OTHERS_EVERY = 100;

function createOutput() {
  let output: Compiled | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => output,
    set(next: Compiled) {
      output = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * `others` is the same output for the frames that aren't being edited: of the drafts it only gets
 * the newest one now and then. A variable's color restyles every layer of a frame, and doing that
 * in all three for each color took longer than the time between two screen updates.
 */
export function createLiveOutput(): LiveOutput & {
  set: (next: Compiled) => void;
  others: LiveOutput;
} {
  const live = createOutput();
  const others = createOutput();
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const share = () => {
    clearTimeout(waiting);
    waiting = undefined;
    const output = live.get();
    if (output) others.set(output);
  };
  return {
    ...live,
    others,
    set(next) {
      live.set(next);
      if (next.draft) waiting ??= setTimeout(share, OTHERS_EVERY);
      else share();
    },
  };
}

const nothing = () => null;

export function useLive(live: LiveOutput): Compiled | null {
  return useSyncExternalStore(live.subscribe, live.get, nothing);
}

/**
 * A layer's code class is the first class on its element in the generated file, so the
 * Layers panel shows exactly what Code View and the exported repo will contain.
 */
export function codeClasses(
  files: Readonly<Record<string, string>>,
  spans: readonly { node: string; path: string; start: number; end: number }[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of spans) {
    if (out.has(s.node)) continue;
    const source = files[s.path];
    if (!source) continue;
    // The opening tag only: up to the first ">" that ends it.
    const open = source.slice(s.start, s.end).split(">")[0] ?? "";
    const m = /\bclass(?:Name)?="([^"\s]+)/.exec(open);
    if (m?.[1]) out.set(s.node, m[1]);
  }
  return out;
}

const TOKENS = { nextjs: "app/tokens.css", astro: "src/styles/tokens.css" } as const;
const ANIMATIONS = { nextjs: "app/animations.css", astro: "src/styles/animations.css" } as const;

/** `classes`: a draft's class names are the saved document's, so they aren't read again. */
function toCompiled(
  out: CompileOutput,
  source: ProjectDocument,
  classes?: Compiled["classes"],
): Compiled {
  const { framework } = source;
  return {
    source,
    draft: classes !== undefined,
    fonts: fontFamilies(source),
    css: out.css,
    instanceCss: out.instanceCss,
    tokens: out.files[TOKENS[framework]],
    animations: out.animations,
    animationsCss: out.files[ANIMATIONS[framework]],
    classes: classes ?? codeClasses(out.files, out.spans),
    files: out.files,
    spans: out.spans,
  };
}

/**
 * Compiles `doc` in the compile worker (P6-2) and keeps the last good output on error.
 * `channel` separates documents that are compiled side by side (the project and the
 * main component being edited), so each keeps its own file diff in the worker.
 *
 * `state` follows the saved document. While `drafting`, `draw` compiles the document with a
 * value that is still changing; its results only reach `live`. When `drafting` ends, the saved
 * document is compiled again, whether or not the change was kept.
 */
export function useCompiled(
  doc: ProjectDocument | null,
  channel = "project",
  drafting = false,
): {
  state: CompileState;
  live: LiveOutput;
  others: LiveOutput;
  draw: (draft: ProjectDocument) => void;
} {
  const [state, setState] = useState<CompileState>({ status: "loading" });
  const [live] = useState(createLiveOutput);
  const key = doc ? `${channel}:${doc.id}` : null;

  useEffect(() => {
    if (!key || !workersAvailable()) return;
    let classes: Compiled["classes"] = new Map();
    return listenCompile(key, (r) => {
      if (r.ok) {
        const output = toCompiled(r.output, r.doc, r.draft ? classes : undefined);
        classes = output.classes;
        live.set(output);
        if (!r.draft) setState({ status: "ready", output });
      } else if (!r.draft)
        // Keep showing the last good output; the message explains why it's stale.
        setState((prev) => ({
          status: "error",
          message: r.message,
          output: prev.status === "loading" ? null : prev.output,
        }));
    });
  }, [key, live]);

  const draw = useCallback(
    (draft: ProjectDocument) => {
      if (key && workersAvailable()) requestCompile(key, draft, { draft: true });
    },
    [key],
  );

  useEffect(() => {
    if (!doc || !key || drafting) return;
    if (workersAvailable()) {
      requestCompile(key, doc);
      return;
    }
    // No workers (tests, very old browsers): compile on the main thread, without drafts.
    let cancelled = false;
    void import("@zerocanvas/compiler-wasm/browser")
      .then(async ({ loadCompiler, compile }) => {
        await loadCompiler();
        if (cancelled) return;
        const output = toCompiled(compile(doc), doc);
        live.set(output);
        setState({ status: "ready", output });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState((prev) => ({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
          output: prev.status === "loading" ? null : prev.output,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [doc, key, drafting, live]);
  return { state, live, others: live.others, draw };
}
