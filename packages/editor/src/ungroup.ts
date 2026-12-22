/**
 * Ungroup (P4B-6), the reverse of "Group into stack": a frame is replaced by its children at
 * its own index in its parent, in one transaction (one undo step). It is built from existing
 * ops (moves, then deleting the emptied frame), so the inverse the ops package records puts
 * the frame back exactly: same id, props, overrides, animation and children's order.
 */
import { BREAKPOINT_IDS, type BreakpointId, type ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import type { MeasureBox } from "./auto-layout.ts";
import { isAbsolute } from "./gestures.ts";
import { type ParentMap, parentMap } from "./tree.ts";

/** What a frame carries that ungrouping drops, so the user is warned first. */
export type UngroupLoss = "fill" | "border" | "shadow" | "padding" | "animation" | "overrides";

export const UNGROUP_LOSS_LABEL: Record<UngroupLoss, string> = {
  fill: "Its fill",
  border: "Its border",
  shadow: "Its shadow",
  padding: "Its padding",
  animation: "Its animation",
  overrides: "Its Tablet or Mobile overrides and hidden settings",
};

/**
 * Where a layer would ungroup to, or null when it can't: only a frame with children inside a
 * container. Page roots and component mains have no parent; instances and other layer types
 * aren't frames.
 */
export function ungroupable(
  doc: ProjectDocument,
  parents: ParentMap,
  id: string,
): { parentId: string; index: number; children: string[] } | null {
  const node = doc.nodes[id];
  if (node?.type !== "frame" || node.children.length === 0) return null;
  if (Object.values(doc.components).some((c) => c.root === id)) return null;
  const parentId = parents.get(id);
  const parent = parentId ? doc.nodes[parentId] : undefined;
  if (!parentId || (parent?.type !== "frame" && parent?.type !== "link")) return null;
  return { parentId, index: parent.children.indexOf(id), children: [...node.children] };
}

const visible = (v: unknown) => typeof v !== "number" || v !== 0;

/** The styling and settings of `id` that ungrouping would lose, in a fixed order. */
export function ungroupLosses(doc: ProjectDocument, id: string): UngroupLoss[] {
  const node = doc.nodes[id];
  if (!node) return [];
  const all = BREAKPOINT_IDS.flatMap((bp) => (node.style[bp] ? [node.style[bp]] : []));
  const out: UngroupLoss[] = [];
  if (all.some((p) => p.fill !== undefined)) out.push("fill");
  if (all.some((p) => p.border && p.border.width > 0)) out.push("border");
  if (all.some((p) => p.shadows && p.shadows.length > 0)) out.push("shadow");
  if (all.some((p) => p.padding && Object.values(p.padding).some(visible))) out.push("padding");
  if (node.animation) out.push("animation");
  const overridden = BREAKPOINT_IDS.some(
    (bp) => bp !== "desktop" && Object.keys(node.style[bp] ?? {}).length > 0,
  );
  const hidden = node.hidden && Object.values(node.hidden).some((h) => h !== undefined);
  if (overridden || hidden) out.push("overrides");
  return out;
}

/**
 * The ops that ungroup `id` at the editing breakpoint, and its children (the new selection).
 * When the frame is absolutely positioned there, its children become absolute in the parent
 * at their rendered boxes, so nothing moves on the canvas; that needs `measure`.
 */
export function ungroupOps(
  doc: ProjectDocument,
  id: string,
  bp: BreakpointId,
  measure?: MeasureBox,
  parents?: ParentMap,
): { ops: Op[]; children: string[] } | null {
  const target = ungroupable(doc, parents ?? parentMap(doc), id);
  if (!target) return null;
  const { parentId, index, children } = target;
  const place: Op[] = [];
  if (isAbsolute(doc, id, bp)) {
    const parentBox = measure?.(parentId);
    const boxes = children.map((c) => measure?.(c) ?? null);
    if (!parentBox || boxes.some((b) => !b)) return null;
    for (const [k, c] of children.entries()) {
      const box = boxes[k] as NonNullable<(typeof boxes)[number]>;
      const style = doc.nodes[c]?.style[bp];
      if (!isAbsolute(doc, c, bp))
        place.push({
          op: "setProp",
          nodeId: c,
          breakpoint: bp,
          key: "position",
          value: "absolute",
        });
      place.push(
        {
          op: "setProp",
          nodeId: c,
          breakpoint: bp,
          key: "left",
          value: Math.round(box.x - parentBox.x),
        },
        {
          op: "setProp",
          nodeId: c,
          breakpoint: bp,
          key: "top",
          value: Math.round(box.y - parentBox.y),
        },
        ...(["right", "bottom"] as const)
          .filter((key) => style?.[key] !== undefined)
          .map((key): Op => ({ op: "resetProp", nodeId: c, breakpoint: bp, key })),
      );
    }
  }
  return {
    children,
    ops: [
      ...children.map((c, k): Op => ({ op: "moveNode", nodeId: c, parentId, index: index + k })),
      ...place,
      { op: "deleteNode", nodeId: id },
    ],
  };
}
