/**
 * Align and distribute for the canvas selection (P4B-2). Only absolute layers have a position
 * of their own: several absolute layers in one parent align to their bounds (and three or more
 * distribute); one aligns to its parent. Flow children are placed by their container's Align
 * and Distribute, so for them the inspector points at the parent instead.
 */
import {
  type AlignMode,
  alignRects,
  boundsOf,
  type DistributeAxis,
  distributeRects,
  type Rect,
} from "@zerocanvas/layout";
import type { BreakpointId, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import type { MeasureBox } from "./auto-layout.ts";
import { isAbsolute } from "./gestures.ts";
import type { ParentMap } from "./tree.ts";

export type AlignState =
  | { kind: "none" }
  /** Some layer follows its container's layout; `parentId` when they share one. */
  | { kind: "flow"; parentId: string | null }
  /** Absolute layers in different containers: nothing to align them to. */
  | { kind: "mixed" }
  | { kind: "absolute"; ids: string[]; parentId: string; canDistribute: boolean };

export function alignState(
  doc: ProjectDocument,
  parents: ParentMap,
  selection: readonly string[],
  bp: BreakpointId,
  pageRoot: string | null,
): AlignState {
  const ids = selection.filter((id) => doc.nodes[id] && id !== pageRoot && parents.has(id));
  if (!ids.length) return { kind: "none" };
  const shared = new Set(ids.map((id) => parents.get(id)));
  const parentId = shared.size === 1 ? ([...shared][0] as string) : null;
  if (!ids.every((id) => isAbsolute(doc, id, bp))) return { kind: "flow", parentId };
  if (!parentId) return { kind: "mixed" };
  return { kind: "absolute", ids, parentId, canDistribute: ids.length >= 3 };
}

const HORIZONTAL: ReadonlySet<AlignMode> = new Set(["left", "center", "right"]);

/** `left`/`top` for the layers that moved, at the editing breakpoint. */
function moveOps(
  bp: BreakpointId,
  ids: readonly string[],
  before: readonly Rect[],
  after: readonly Rect[],
  parent: Rect,
): Op[] {
  const ops: Op[] = [];
  ids.forEach((id, i) => {
    const a = before[i] as Rect;
    const b = after[i] as Rect;
    if (Math.round(a.x) !== Math.round(b.x))
      ops.push({
        op: "setProp",
        nodeId: id,
        breakpoint: bp,
        key: "left",
        value: Math.round(b.x - parent.x),
      });
    if (Math.round(a.y) !== Math.round(b.y))
      ops.push({
        op: "setProp",
        nodeId: id,
        breakpoint: bp,
        key: "top",
        value: Math.round(b.y - parent.y),
      });
  });
  return ops;
}

function measured(state: AlignState, measure: MeasureBox) {
  if (state.kind !== "absolute") return null;
  const parent = measure(state.parentId);
  const boxes = state.ids.map((id) => measure(id));
  if (!parent || boxes.some((b) => !b)) return null;
  return { parent, boxes: boxes as Rect[] };
}

/** One transaction (empty when nothing moves); null when the selection can't be aligned. */
export function alignOps(
  state: AlignState,
  bp: BreakpointId,
  measure: MeasureBox,
  mode: AlignMode,
): Op[] | null {
  const m = measured(state, measure);
  if (!m || state.kind !== "absolute") return null;
  const to = state.ids.length === 1 ? m.parent : (boundsOf(m.boxes) as Rect);
  const after = alignRects(m.boxes, mode, to);
  // Only the aligned axis is written, so the other offset isn't overridden on tablet/mobile.
  const kept = after.map((r, i) =>
    HORIZONTAL.has(mode)
      ? { ...r, y: (m.boxes[i] as Rect).y }
      : { ...r, x: (m.boxes[i] as Rect).x },
  );
  return moveOps(bp, state.ids, m.boxes, kept, m.parent);
}

export function distributeOps(
  state: AlignState,
  bp: BreakpointId,
  measure: MeasureBox,
  axis: DistributeAxis,
): Op[] | null {
  if (state.kind !== "absolute" || !state.canDistribute) return null;
  const m = measured(state, measure);
  if (!m) return null;
  return moveOps(bp, state.ids, m.boxes, distributeRects(m.boxes, axis), m.parent);
}
