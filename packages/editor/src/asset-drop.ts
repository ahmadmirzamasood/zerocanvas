/**
 * Dropping an image on the canvas (PRD F29, P4B-3): an asset dragged from the Assets panel or
 * image files from the OS. In auto layout the image goes in at the insertion line (the same
 * `dropIndex`/`dropLine` preview as a layer drag); in a Free container (every child absolute)
 * it is placed absolute, centred on the drop point. Either way it is one `insertNodes` op.
 */
import type { Point } from "@zerocanvas/layout";
import { type BreakpointId, childrenOf, type ImageNode } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { type FlowDropContext, flowDrop, isAbsolute } from "./gestures.ts";
import { hitPath } from "./hit.ts";
import { canContain } from "./tree.ts";

/** The drag data type of an asset dragged from the Assets panel; the value is its id. */
export const ASSET_DRAG_TYPE = "application/x-zerocanvas-asset";

/** The ghost size of dropped files, whose size is known only after the upload. */
export const FILE_DROP_SIZE = { width: 240, height: 160 };

export type InsertDropContext = FlowDropContext & {
  bp: BreakpointId;
  /** Locked layers (and everything inside them) don't take drops. */
  locked?: ReadonlySet<string>;
};

export type InsertDrop =
  | { kind: "none" }
  | {
      kind: "flow";
      parentId: string;
      index: number;
      line: { x1: number; y1: number; x2: number; y2: number };
    }
  /** `point` is relative to the parent's box. */
  | { kind: "absolute"; parentId: string; index: number; point: Point };

/** Where an image dropped at `p` (frame-local world pixels) would go. */
export function insertDropAt(ctx: InsertDropContext, p: Point): InsertDrop {
  const { doc, boxes, bp } = ctx;
  const path = hitPath(doc, ctx.pageRoot, boxes, p);
  const cut = path.findIndex((id) => ctx.locked?.has(id));
  const open = cut >= 0 ? path.slice(0, cut) : path;
  const target = open.findLast((id) => canContain(doc, id, []));
  if (!target) return { kind: "none" };
  const kids = childrenOf(doc.nodes[target] as never) as string[];
  const box = boxes.get(target);
  if (box && kids.length > 0 && kids.every((c) => isAbsolute(doc, c, bp)))
    return {
      kind: "absolute",
      parentId: target,
      index: kids.length,
      point: { x: p.x - box.x, y: p.y - box.y },
    };
  // Auto layout: the shared drop rules, limited to the unlocked part of the page.
  const lockedBoxes =
    cut >= 0
      ? new Map([...boxes].filter(([id]) => !isInside(ctx, id, path[cut] as string)))
      : boxes;
  const drop = flowDrop({ ...ctx, boxes: lockedBoxes }, [], p);
  return drop ? { kind: "flow", ...drop } : { kind: "none" };
}

function isInside(ctx: InsertDropContext, id: string, ancestor: string): boolean {
  for (let cur: string | undefined = id; cur; cur = ctx.parents.get(cur))
    if (cur === ancestor) return true;
  return false;
}

/** The node's size at `bp` (fixed sizes only; images are inserted with a fixed size). */
function sizeOf(node: ImageNode, bp: BreakpointId) {
  const s = { ...node.style.desktop, ...node.style[bp] };
  const fixed = (v: typeof s.width) =>
    v?.type === "fixed" && typeof v.value === "number" ? v.value : 0;
  return { width: fixed(s.width), height: fixed(s.height) };
}

/** The one op that inserts `node` where it was dropped, or none. */
export function dropInsertOps(drop: InsertDrop, node: ImageNode, bp: BreakpointId): Op[] {
  if (drop.kind === "none") return [];
  if (drop.kind === "flow")
    return [{ op: "insertNodes", parentId: drop.parentId, index: drop.index, nodes: [node] }];
  const { width, height } = sizeOf(node, bp);
  const placed: ImageNode = {
    ...node,
    style: {
      ...node.style,
      [bp]: {
        ...node.style[bp],
        position: "absolute",
        left: Math.round(drop.point.x - width / 2),
        top: Math.round(drop.point.y - height / 2),
      },
    },
  };
  return [{ op: "insertNodes", parentId: drop.parentId, index: drop.index, nodes: [placed] }];
}
