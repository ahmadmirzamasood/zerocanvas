/**
 * Align and distribute (P4B-2). Pure rectangle math: the editor measures the rendered boxes,
 * calls these, and writes the moved layers' `left`/`top`. Rectangles keep their size.
 */
import type { Rect } from "./geometry.ts";

export const ALIGN_MODES = ["left", "center", "right", "top", "middle", "bottom"] as const;
export type AlignMode = (typeof ALIGN_MODES)[number];
export type DistributeAxis = "horizontal" | "vertical";

/** The smallest rectangle around all of `rects`. */
export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Aligns every rectangle to an edge or centre line of `to` (the selection's bounds, or the
 * parent's box when one layer is aligned on its own).
 */
export function alignRects(rects: readonly Rect[], mode: AlignMode, to: Rect): Rect[] {
  return rects.map((r) => {
    switch (mode) {
      case "left":
        return { ...r, x: to.x };
      case "center":
        return { ...r, x: to.x + (to.width - r.width) / 2 };
      case "right":
        return { ...r, x: to.x + to.width - r.width };
      case "top":
        return { ...r, y: to.y };
      case "middle":
        return { ...r, y: to.y + (to.height - r.height) / 2 };
      default:
        return { ...r, y: to.y + to.height - r.height };
    }
  });
}

/**
 * Spaces rectangles evenly along an axis: the first and last stay put and the gaps between
 * neighbours become equal (negative when they overlap). Order follows position on that axis;
 * the result is in the input order. Fewer than three rectangles are returned unchanged.
 */
export function distributeRects(rects: readonly Rect[], axis: DistributeAxis): Rect[] {
  if (rects.length < 3) return rects.map((r) => ({ ...r }));
  const pos = axis === "horizontal" ? "x" : "y";
  const size = axis === "horizontal" ? "width" : "height";
  const order = rects
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) => a.r[pos] - b.r[pos] || a.r[pos] + a.r[size] - (b.r[pos] + b.r[size]) || a.i - b.i,
    );
  const first = order[0]?.r as Rect;
  const last = order.at(-1)?.r as Rect;
  const span = last[pos] + last[size] - first[pos];
  const total = order.reduce((s, o) => s + o.r[size], 0);
  const gap = (span - total) / (order.length - 1);
  const out: Rect[] = rects.map((r) => ({ ...r }));
  let at = first[pos];
  for (const { r, i } of order) {
    (out[i] as Rect)[pos] = at;
    at += r[size] + gap;
  }
  return out;
}
