/**
 * ▶ Play on the canvas (P6A-4). Canvas frames don't animate while you design; Play adds a
 * layer's animation classes to its elements in every frame for one run, then takes them off.
 * In view layers play as if they had just scrolled in, and loops run twice. The frame's
 * stylesheet already holds the site's `animations.css` and each element's `--zc-*` values.
 */
import type { NodeAnimation } from "@zerocanvas/compiler-wasm";
import { type Animation, childrenOf, type ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { same } from "./share-doc.ts";

/** The elements Play animates for `ids`: each animated layer, or its staggered children. */
export function playTargets(
  doc: ProjectDocument,
  ids: readonly string[],
  animations: Readonly<Record<string, NodeAnimation>>,
): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const n = doc.nodes[id];
    if (!n?.animation) continue;
    if (n.animation.staggerChildren !== undefined) {
      for (const c of childrenOf(n)) if (animations[c]) out.push(c);
    } else if (animations[id]) out.push(id);
  }
  return out;
}

/** The classes Play puts on: the site's, with In view replaced by a plain run. */
export function playClasses(a: NodeAnimation): string[] {
  return a.classes.split(" ").map((c) => (c === "zc-view" || c === "zc-view-once" ? "zc-load" : c));
}

/** Milliseconds one run takes, from the element's `--zc-*` values (defaults as in CSS). */
export function playDuration(a: NodeAnimation): number {
  const ms = (name: string, fallback: number) => {
    const m = new RegExp(`${name}:\\s*(-?[\\d.]+)ms`).exec(a.vars);
    return m ? Number(m[1]) : fallback;
  };
  const runs = a.classes.split(" ").includes("zc-loop") ? 2 : 1;
  return ms("--zc-delay", 0) + ms("--zc-duration", 600) * runs;
}

const running = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/** Plays `ids` in every frame under `root`; returns how long the longest run takes. */
export function play(
  root: ParentNode,
  doc: ProjectDocument,
  ids: readonly string[],
  animations: Readonly<Record<string, NodeAnimation>>,
): number {
  let longest = 0;
  for (const id of playTargets(doc, ids, animations)) {
    const a = animations[id] as NodeAnimation;
    const classes = playClasses(a);
    const time = playDuration(a);
    longest = Math.max(longest, time);
    const selector = `[data-zc-frame] :is([data-zc-node="${id}"],[data-zc-c="${id}"])`;
    for (const el of root.querySelectorAll<HTMLElement>(selector)) {
      const prev = running.get(el);
      if (prev) clearTimeout(prev);
      // Restart: take the classes off and force a style flush before putting them back.
      el.classList.remove(...classes);
      void el.offsetWidth;
      el.classList.add(...classes);
      running.set(
        el,
        setTimeout(() => {
          el.classList.remove(...classes);
          running.delete(el);
        }, time + 100),
      );
    }
  }
  return longest;
}

type AnimationEdit = { id: string; animation: Animation };

/** The animation these ops give a layer, if that is what they do. */
function animationEdit(ops: readonly Op[]): AnimationEdit | null {
  for (const op of ops)
    if (op.op === "setNodeFields" && op.fields.animation)
      return { id: op.nodeId, animation: op.fields.animation as Animation };
  return null;
}

type CompiledAnimations = {
  source: ProjectDocument;
  animations?: Readonly<Record<string, NodeAnimation>>;
};

/**
 * Plays an animation while it is being edited (P11-30): each new setting once, as soon as the
 * canvas has its styles. Only edits made here count, so undo and other people's changes don't
 * set the canvas in motion.
 */
export function createLivePlay(
  run: (
    doc: ProjectDocument,
    id: string,
    animations: Readonly<Record<string, NodeAnimation>>,
  ) => void,
) {
  /** An edit the canvas has no styles for yet. */
  let waiting: (AnimationEdit & { saved: boolean }) | null = null;
  /** The unsaved setting played last: saving it doesn't play it again. */
  let played: AnimationEdit | null = null;
  const next = (ops: readonly Op[], saved: boolean) => {
    const edit = animationEdit(ops);
    const seen = played && same(played, edit);
    waiting = edit && !seen ? { ...edit, saved } : null;
  };
  return {
    /** A value on the way, or null when the edit ended without a change. */
    preview(ops: readonly Op[] | null) {
      if (ops) return next(ops, false);
      waiting = null;
      played = null;
    },
    saved(ops: readonly Op[]) {
      next(ops, true);
      played = null;
    },
    /** New styles are on the canvas. */
    compiled({ source, animations }: CompiledAnimations) {
      if (!waiting || !same(source.nodes[waiting.id]?.animation, waiting.animation)) return;
      const { saved, ...edit } = waiting;
      waiting = null;
      played = saved ? null : edit;
      run(source, edit.id, animations ?? {});
    },
  };
}
