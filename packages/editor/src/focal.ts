/**
 * Crop focal point (P4B-10). A cropped image keeps the point at `focal` (percent from the
 * top-left) in view; it is CSS `object-position`, so the same percentage of the image sits at
 * the same percentage of the layer's box. That makes the canvas marker simple: it is drawn
 * at (x%, y%) of the layer's box, and a drag reads the pointer's place in that box.
 */

import type { Point, Rect } from "@zerocanvas/layout";
import type { BreakpointId, Focal, Node, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { effective, setProp } from "./inspector/model.ts";

/** CSS's own default, `object-position: 50% 50%`. */
export const DEFAULT_FOCAL: Focal = { x: 50, y: 50 };

/** The focal point at `bp`, or null when the layer isn't a cropped image. */
export function focalAt(doc: ProjectDocument, node: Node, bp: BreakpointId): Focal | null {
  if (node.type !== "image" || node.fit !== "crop") return null;
  return effective(doc, node, bp, "focal") ?? DEFAULT_FOCAL;
}

const percent = (v: number, start: number, size: number) =>
  size > 0 ? Math.round(Math.min(100, Math.max(0, ((v - start) / size) * 100))) : 50;

/** The focal point under `point` in a layer drawn at `rect` (same coordinates). */
export function focalFromPoint(rect: Rect, point: Point): Focal {
  return {
    x: percent(point.x, rect.x, rect.width),
    y: percent(point.y, rect.y, rect.height),
  };
}

/** One change at the editing breakpoint (an override below desktop). */
export function focalOps(nodeId: string, bp: BreakpointId, focal: Focal): Op[] {
  return [setProp(nodeId, bp, "focal", focal)];
}
