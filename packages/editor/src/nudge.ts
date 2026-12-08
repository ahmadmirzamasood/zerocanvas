/**
 * Arrow-key nudge (P4B-5). Absolute layers move 1 px (Shift: 10 px) at the editing breakpoint,
 * so on Tablet or Mobile the move is an override. A layer in auto layout has no position of its
 * own: arrows along its parent's direction move it one place in the order instead, as
 * Alt+↑/↓ does. A burst of nudges is one undo step (`createNudgeBurst` names the group).
 */
import type { BreakpointId, Node, ProjectDocument } from "@zerocanvas/model";
import { childrenOf } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import type { MeasureBox } from "./auto-layout.ts";
import { effectiveProp, isAbsolute, reorderOps } from "./gestures.ts";
import type { ParentMap } from "./tree.ts";

export type ArrowDir = "left" | "right" | "up" | "down";

export const NUDGE_STEP = 1;
export const NUDGE_BIG_STEP = 10;
/** A pause longer than this between nudges starts a new undo step. */
export const NUDGE_BURST_MS = 1000;

export type NudgeContext = {
  doc: ProjectDocument;
  parents: ParentMap;
  selection: readonly string[];
  bp: BreakpointId;
  pageRoot?: string | null;
  /** Rendered boxes, for a layer without a left/top of its own yet. */
  measure?: MeasureBox;
};

const HORIZONTAL: ReadonlySet<ArrowDir> = new Set(["left", "right"]);

/** How a container orders its children: a stack is a row unless it says column. */
export function childAxis(doc: ProjectDocument, parentId: string, bp: BreakpointId): "x" | "y" {
  const parent = doc.nodes[parentId];
  if (!parent) return "y";
  const display = effectiveProp(doc, parent, bp, "display");
  // Grids fill row by row, so the next place is to the right.
  if (display === "grid") return "x";
  if (display === "stack")
    return effectiveProp(doc, parent, bp, "direction") === "column" ? "y" : "x";
  return "y";
}

/**
 * The ops for one arrow press: `[]` when the layer can't go further (the key is still the
 * nudge's), `null` when the selection can't be nudged that way at all.
 */
export function nudgeOps(ctx: NudgeContext, dir: ArrowDir, big: boolean): Op[] | null {
  const { doc, parents, bp } = ctx;
  const ids = ctx.selection.filter((id) => doc.nodes[id] && id !== ctx.pageRoot && parents.has(id));
  if (!ids.length || ids.length !== ctx.selection.length) return null;
  const sign = dir === "left" || dir === "up" ? -1 : 1;
  const horizontal = HORIZONTAL.has(dir);

  if (ids.every((id) => isAbsolute(doc, id, bp))) {
    const key = horizontal ? "left" : "top";
    const step = sign * (big ? NUDGE_BIG_STEP : NUDGE_STEP);
    const ops: Op[] = [];
    for (const id of ids) {
      const from = offset(ctx, id, key);
      if (from === null) return null;
      // Only the moved axis is written, so the other isn't overridden on Tablet or Mobile.
      ops.push({ op: "setProp", nodeId: id, breakpoint: bp, key, value: Math.round(from + step) });
    }
    return ops;
  }

  // Auto layout: one layer moves one place along its parent's direction.
  const id = ids[0] as string;
  const parentId = parents.get(id) as string;
  if (ids.length !== 1 || isAbsolute(doc, id, bp)) return null;
  if ((childAxis(doc, parentId, bp) === "x") !== horizontal) return null;
  const siblings = childrenOf(doc.nodes[parentId] as Node);
  const at = siblings.indexOf(id) + sign;
  if (at < 0 || at > siblings.length - 1) return [];
  return reorderOps(doc, parents, [id], parentId, at);
}

/** The layer's offset at the editing breakpoint: its own, else where it's drawn. */
function offset(ctx: NudgeContext, id: string, key: "left" | "top"): number | null {
  const own = effectiveProp(ctx.doc, ctx.doc.nodes[id] as Node, ctx.bp, key);
  if (typeof own === "number") return own;
  const parentId = ctx.parents.get(id);
  const box = ctx.measure?.(id);
  const parent = parentId ? ctx.measure?.(parentId) : null;
  if (!box || !parent) return null;
  return key === "left" ? box.x - parent.x : box.y - parent.y;
}

/**
 * Names the undo group of each nudge: the same while the same layers keep moving on the same
 * breakpoint without a pause, a new one otherwise.
 */
export function createNudgeBurst(now: () => number = Date.now): (key: string) => string {
  let last = { key: "", at: Number.NEGATIVE_INFINITY, n: 0 };
  return (key) => {
    const t = now();
    const n = key === last.key && t - last.at <= NUDGE_BURST_MS ? last.n : last.n + 1;
    last = { key, at: t, n };
    return `nudge:${key}#${n}`;
  };
}
