/**
 * Hit testing against measured layer boxes (frame-local world coordinates), and the
 * click-to-select rules. Boxes come from the rendered DOM; the walk follows the model tree so
 * the answer is a layer path, not a DOM node.
 */

import {
  containsPoint,
  intersectRect,
  type Point,
  type Rect,
  rectFromPoints,
  rectsTouch,
} from "@zerocanvas/layout";
import { type BreakpointId, childrenOf, type Node, type ProjectDocument } from "@zerocanvas/model";
import { hiddenAt, type ParentMap, pathTo } from "./tree.ts";

export type Boxes = ReadonlyMap<string, Rect>;

/** The deepest layer under `p` and its ancestors, root first. Later siblings paint on top. */
export function hitPath(doc: ProjectDocument, rootId: string, boxes: Boxes, p: Point): string[] {
  const root = boxes.get(rootId);
  if (!root || !containsPoint(root, p)) return [];
  const path = [rootId];
  let cur = rootId;
  for (;;) {
    const node = doc.nodes[cur];
    if (!node) break;
    const kids = childrenOf(node);
    let next: string | null = null;
    for (let i = kids.length - 1; i >= 0; i--) {
      const id = kids[i] as string;
      const box = boxes.get(id);
      if (box && box.width > 0 && box.height > 0 && containsPoint(box, p)) {
        next = id;
        break;
      }
    }
    if (!next) break;
    path.push(next);
    cur = next;
  }
  return path;
}

/**
 * Which layer a click selects (Figma-like): the layer at the current level, i.e. the child of
 * the deepest hit ancestor that contains the current selection's parent. With nothing
 * selected that is a direct child of the page body. `deep` (Ctrl/Cmd) selects the deepest.
 */
export function clickTarget(
  path: readonly string[],
  parents: ParentMap,
  selected: string | null,
  deep: boolean,
): string | null {
  if (path.length === 0) return null;
  if (deep || path.length === 1) return path.at(-1) as string;
  const context = selected ? pathTo(parents, selected).slice(0, -1) : [path[0] as string];
  // The deepest path entry that is in the selection's ancestor chain.
  let level = 0;
  for (const [i, id] of path.entries()) if (context.includes(id)) level = i;
  return path[Math.min(level + 1, path.length - 1)] as string;
}

/** Double-click goes one level into the selected layer. */
export function drillTarget(path: readonly string[], selected: string | null): string | null {
  if (!selected) return null;
  const i = path.indexOf(selected);
  if (i < 0) return null;
  return path[i + 1] ?? null;
}

// ——— Marquee and Select all (P4B-4) ———

/**
 * The marquee in frame-local coordinates: the box between two world points, clipped to the
 * breakpoint frame it is drawn in, or null when it doesn't reach that frame. One frame per
 * gesture: the same layers exist in every frame, so a box across two would be ambiguous.
 */
export function marqueeBox(start: Point, end: Point, frame: Rect): Rect | null {
  const clipped = intersectRect(rectFromPoints(start, end), frame);
  return clipped && { ...clipped, x: clipped.x - frame.x, y: clipped.y - frame.y };
}

/**
 * The layer whose children a marquee or Select all picks: the selection's parent, or the page
 * body when nothing (or the body itself) is selected. The last selected layer decides, as it
 * does for clicks.
 */
export function selectionLevel(
  parents: ParentMap,
  pageRoot: string,
  selection: readonly string[],
): string {
  const last = selection.at(-1);
  if (!last || last === pageRoot) return pageRoot;
  return parents.get(last) ?? pageRoot;
}

export type MarqueeInput = {
  doc: ProjectDocument;
  parents: ParentMap;
  pageRoot: string;
  selection: readonly string[];
  /** Measured boxes on `bp` (frame-local world px). */
  boxes: Boxes;
  bp: BreakpointId;
  /** Locked layers: neither they nor anything inside them can be picked. */
  locked?: ReadonlySet<string>;
};

/** Candidates at the selection's level: not hidden on `bp`, not locked or inside a lock. */
function levelCandidates(input: MarqueeInput): string[] {
  const { doc, parents, pageRoot, selection, bp, locked } = input;
  const level = selectionLevel(parents, pageRoot, selection);
  const parent = doc.nodes[level];
  if (!parent) return [];
  const lockedAbove = locked ? pathTo(parents, level).some((id) => locked.has(id)) : false;
  if (lockedAbove) return [];
  return childrenOf(parent).filter((id) => {
    const node: Node | undefined = doc.nodes[id];
    return Boolean(node) && !locked?.has(id) && !hiddenAt(doc, node as Node, bp);
  });
}

/** The layers a marquee `box` (frame-local) touches at the selection's level, in tree order. */
export function marqueeHits(input: MarqueeInput, box: Rect): string[] {
  return levelCandidates(input).filter((id) => {
    const b = input.boxes.get(id);
    return Boolean(b && b.width > 0 && b.height > 0 && rectsTouch(b as Rect, box));
  });
}

/** The selection after a marquee: its hits, or (Shift) the old selection plus the hits. */
export function marqueeSelection(
  selection: readonly string[],
  hits: readonly string[],
  additive: boolean,
  pageRoot: string,
): string[] {
  if (!additive) return [...hits];
  const out = selection.filter((id) => id !== pageRoot);
  for (const id of hits) if (!out.includes(id)) out.push(id);
  return out;
}

/** Mod+A: every pickable sibling of the selection, or the page's top-level layers. */
export function selectAllTargets(input: Omit<MarqueeInput, "boxes">): string[] {
  return levelCandidates({ ...input, boxes: new Map() });
}
