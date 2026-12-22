/**
 * Snapping for absolute moves and resizes (ARCHITECTURE §8): the moving rectangle's edges and
 * center snap to the parent's and siblings' edges and centers within a threshold, and its gap to
 * a neighbour snaps to a gap its siblings already use (equal spacing, P4B-8). Returns the
 * snapped rectangle, the guide lines and the spacing markers to draw.
 */
import type { Rect } from "./geometry.ts";

export type Guide = { axis: "x" | "y"; at: number; from: number; to: number };

/**
 * One gap to mark: along `axis` from `from` to `to`, drawn at `at` on the other axis (the
 * middle of the extent the two layers share).
 */
export type Spacing = { axis: "x" | "y"; from: number; to: number; at: number; gap: number };

export type SnapTargets = {
  xs: number[];
  ys: number[];
  rects: Rect[];
  /** The siblings alone (no parent), for equal spacing. */
  siblings: Rect[];
  /** Gaps between neighbouring siblings on each axis. */
  gaps: { x: number[]; y: number[] };
};

/** Edges and centers of the parent and every sibling, and the gaps between the siblings. */
export function snapTargets(parent: Rect, siblings: readonly Rect[]): SnapTargets {
  const all = [parent, ...siblings];
  return {
    xs: all.flatMap((r) => [r.x, r.x + r.width / 2, r.x + r.width]),
    ys: all.flatMap((r) => [r.y, r.y + r.height / 2, r.y + r.height]),
    rects: [parent, ...siblings],
    siblings: [...siblings],
    gaps: {
      x: siblingGaps(siblings, "x").map((g) => g.gap),
      y: siblingGaps(siblings, "y").map((g) => g.gap),
    },
  };
}

// ——— Equal spacing ———

type Axis = "x" | "y";

/** Gaps within this much of each other are equal: measured boxes have fractional edges. */
const SAME_GAP = 0.5;

const lo = (r: Rect, a: Axis) => (a === "x" ? r.x : r.y);
const len = (r: Rect, a: Axis) => (a === "x" ? r.width : r.height);
const hi = (r: Rect, a: Axis) => lo(r, a) + len(r, a);
const cross = (a: Axis): Axis => (a === "x" ? "y" : "x");
const round = (v: number) => Math.round(v * 100) / 100;

/** Whether two rectangles share some extent across the axis (so they sit in one row/column). */
function sideBySide(a: Rect, b: Rect, axis: Axis): boolean {
  const c = cross(axis);
  return Math.min(hi(a, c), hi(b, c)) - Math.max(lo(a, c), lo(b, c)) > 0;
}

/**
 * The neighbour after `r` along the axis: the first rectangle beside it that starts past its
 * end. None when the nearest thing beside it overlaps its end (nothing to measure to).
 */
function nextAfter(r: Rect, rects: readonly Rect[], axis: Axis): Rect | undefined {
  let best: Rect | undefined;
  for (const t of rects)
    if (t !== r && sideBySide(r, t, axis) && hi(t, axis) > hi(r, axis) + SAME_GAP)
      if (!best || lo(t, axis) < lo(best, axis)) best = t;
  return best && lo(best, axis) >= hi(r, axis) - SAME_GAP ? best : undefined;
}

function nextBefore(r: Rect, rects: readonly Rect[], axis: Axis): Rect | undefined {
  let best: Rect | undefined;
  for (const t of rects)
    if (t !== r && sideBySide(r, t, axis) && lo(t, axis) < lo(r, axis) - SAME_GAP)
      if (!best || hi(t, axis) > hi(best, axis)) best = t;
  return best && hi(best, axis) <= lo(r, axis) + SAME_GAP ? best : undefined;
}

export type Gap = { before: Rect; after: Rect; gap: number };

function gapBetween(before: Rect, after: Rect, axis: Axis): Gap {
  return { before, after, gap: round(lo(after, axis) - hi(before, axis)) };
}

/** Gaps between neighbouring rectangles along an axis, in order of position. */
export function siblingGaps(rects: readonly Rect[], axis: Axis): Gap[] {
  const out: Gap[] = [];
  for (const a of rects) {
    const b = nextAfter(a, rects, axis);
    if (b) {
      const g = gapBetween(a, b, axis);
      if (g.gap > SAME_GAP) out.push(g);
    }
  }
  return out.sort((p, q) => lo(p.before, axis) - lo(q.before, axis) || p.gap - q.gap);
}

function toSpacing(g: Gap, axis: Axis): Spacing {
  const c = cross(axis);
  const from = Math.max(lo(g.before, c), lo(g.after, c));
  const to = Math.min(hi(g.before, c), hi(g.after, c));
  return { axis, from: hi(g.before, axis), to: lo(g.after, axis), at: (from + to) / 2, gap: g.gap };
}

function markersOn(rect: Rect, siblings: readonly Rect[], axis: Axis): Spacing[] {
  const all = [...siblings, rect];
  const before = nextBefore(rect, all, axis);
  const after = nextAfter(rect, all, axis);
  const own = [
    ...(before ? [gapBetween(before, rect, axis)] : []),
    ...(after ? [gapBetween(rect, after, axis)] : []),
  ].filter((g) => g.gap > SAME_GAP);
  const others = siblingGaps(all, axis).filter((g) => g.before !== rect && g.after !== rect);
  const marked = new Set<Gap>();
  for (const g of own) {
    const same = [...own, ...others].filter((o) => o !== g && Math.abs(o.gap - g.gap) <= SAME_GAP);
    if (same.length === 0) continue;
    marked.add(g);
    for (const o of same) marked.add(o);
  }
  return [...marked].map((g) => toSpacing(g, axis)).sort((p, q) => p.from - q.from);
}

/**
 * The equal-spacing markers for a layer at `rect` among its siblings: each of its gaps to a
 * neighbour that equals another gap in the same row or column, and the gaps it equals.
 */
export function spacingMarkers(rect: Rect, siblings: readonly Rect[]): Spacing[] {
  return [...markersOn(rect, siblings, "x"), ...markersOn(rect, siblings, "y")];
}

/**
 * The closest candidate within the threshold where the placed rectangle really has an equal
 * gap. Candidates come from every sibling and gap; checking the result drops the ones a sibling
 * in between would break.
 */
function spacingSnap(
  from: number,
  candidates: readonly number[],
  place: (v: number) => Rect,
  siblings: readonly Rect[],
  axis: Axis,
  threshold: number,
): { delta: number; rect: Rect } | null {
  const near = candidates
    .map((c) => ({ c, d: c - from }))
    .filter((o) => Math.abs(o.d) <= threshold)
    .sort((p, q) => Math.abs(p.d) - Math.abs(q.d));
  for (const { c, d } of near) {
    const rect = place(c);
    if (len(rect, axis) >= 1 && markersOn(rect, siblings, axis).length > 0)
      return { delta: d, rect };
  }
  return null;
}

/** Where a moved rectangle could start so a gap to a neighbour equals an existing gap. */
function moveCandidates(r: Rect, targets: SnapTargets, axis: Axis): number[] {
  const beside = targets.siblings.filter((t) => sideBySide(r, t, axis));
  const out: number[] = [];
  for (const t of beside)
    for (const g of targets.gaps[axis]) out.push(hi(t, axis) + g, lo(t, axis) - g - len(r, axis));
  // Midway between two neighbours: the gaps on both sides are equal.
  for (const a of beside)
    for (const b of beside)
      if (hi(a, axis) <= lo(b, axis)) out.push((hi(a, axis) + lo(b, axis) - len(r, axis)) / 2);
  return out;
}

function withLo(r: Rect, axis: Axis, v: number): Rect {
  return axis === "x" ? { ...r, x: v } : { ...r, y: v };
}

function withLen(r: Rect, axis: Axis, v: number): Rect {
  return axis === "x" ? { ...r, width: v } : { ...r, height: v };
}

function nearest(values: readonly number[], targets: readonly number[], threshold: number) {
  let best: { delta: number; target: number } | null = null;
  for (const v of values)
    for (const t of targets) {
      const d = t - v;
      if (Math.abs(d) <= threshold && (!best || Math.abs(d) < Math.abs(best.delta)))
        best = { delta: d, target: t };
    }
  return best;
}

function guidesAt(axis: "x" | "y", at: number, moved: Rect, rects: readonly Rect[]): Guide[] {
  // A guide spans the moved rectangle and every rectangle that touches the line.
  const touching = [moved, ...rects].filter((r) =>
    axis === "x"
      ? [r.x, r.x + r.width / 2, r.x + r.width].some((v) => Math.abs(v - at) < 0.5)
      : [r.y, r.y + r.height / 2, r.y + r.height].some((v) => Math.abs(v - at) < 0.5),
  );
  const lo = Math.min(...touching.map((r) => (axis === "x" ? r.y : r.x)));
  const hi = Math.max(...touching.map((r) => (axis === "x" ? r.y + r.height : r.x + r.width)));
  return [{ axis, at, from: lo, to: hi }];
}

/**
 * Snaps a moved rectangle (all edges and the center move together). On each axis the closer of
 * edge alignment and equal spacing wins; on a tie, alignment.
 */
export function snapMove(
  rect: Rect,
  targets: SnapTargets,
  threshold: number,
): { rect: Rect; guides: Guide[]; spacing: Spacing[] } {
  let out = rect;
  const hits: [Axis, number][] = [];
  for (const axis of ["x", "y"] as const) {
    const edge = nearest(
      [lo(out, axis), lo(out, axis) + len(out, axis) / 2, hi(out, axis)],
      axis === "x" ? targets.xs : targets.ys,
      threshold,
    );
    const space = spacingSnap(
      lo(out, axis),
      moveCandidates(out, targets, axis),
      (v) => withLo(out, axis, v),
      targets.siblings,
      axis,
      threshold,
    );
    if (space && (!edge || Math.abs(space.delta) < Math.abs(edge.delta))) out = space.rect;
    else if (edge) {
      out = withLo(out, axis, lo(out, axis) + edge.delta);
      hits.push([axis, edge.target]);
    }
  }
  const guides = hits.flatMap(([axis, at]) => guidesAt(axis, at, out, targets.rects));
  return { rect: out, guides, spacing: spacingMarkers(out, targets.siblings) };
}

export type Edges = { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean };

/**
 * Snaps only the edges being dragged by a resize handle: to edges and centers, or so the gap to
 * the neighbour on that side equals an existing gap (including the one on the fixed side).
 */
export function snapResize(
  rect: Rect,
  edges: Edges,
  targets: SnapTargets,
  threshold: number,
): { rect: Rect; guides: Guide[]; spacing: Spacing[] } {
  let r = rect;
  const axes = [
    ["x", edges.left, edges.right],
    ["y", edges.top, edges.bottom],
  ] as const;
  for (const [axis, start, end] of axes) {
    if (!start && !end) continue;
    const beside = targets.siblings.filter((t) => sideBySide(r, t, axis));
    const values = axis === "x" ? targets.xs : targets.ys;
    const a = lo(r, axis);
    const b = hi(r, axis);
    let v: number;
    let place: (c: number) => Rect;
    let candidates: number[];
    if (start) {
      // The far edge stays put, so the gap after it is fixed: matching it is equal spacing too.
      const after = nextAfter(r, targets.siblings, axis);
      const gaps = [...targets.gaps[axis], ...(after ? [lo(after, axis) - b] : [])];
      v = a;
      place = (c) => withLen(withLo(r, axis, c), axis, b - c);
      candidates = beside.flatMap((t) => gaps.map((g) => hi(t, axis) + g));
    } else {
      const before = nextBefore(r, targets.siblings, axis);
      const gaps = [...targets.gaps[axis], ...(before ? [a - hi(before, axis)] : [])];
      v = b;
      place = (c) => withLen(r, axis, c - a);
      candidates = beside.flatMap((t) => gaps.map((g) => lo(t, axis) - g));
    }
    const edge = nearest([v], values, threshold);
    const space = spacingSnap(v, candidates, place, targets.siblings, axis, threshold);
    if (space && (!edge || Math.abs(space.delta) < Math.abs(edge.delta))) r = space.rect;
    else if (edge) r = place(v + edge.delta);
  }
  const { x, y, width, height } = r;
  const guides: Guide[] = [];
  const snapX = (v: number) => nearest([v], targets.xs, threshold);
  const snapY = (v: number) => nearest([v], targets.ys, threshold);
  const out = { x, y, width: Math.max(1, width), height: Math.max(1, height) };
  if (edges.left && snapX(out.x)?.delta === 0)
    guides.push(...guidesAt("x", out.x, out, targets.rects));
  if (edges.right && snapX(out.x + out.width)?.delta === 0)
    guides.push(...guidesAt("x", out.x + out.width, out, targets.rects));
  if (edges.top && snapY(out.y)?.delta === 0)
    guides.push(...guidesAt("y", out.y, out, targets.rects));
  if (edges.bottom && snapY(out.y + out.height)?.delta === 0)
    guides.push(...guidesAt("y", out.y + out.height, out, targets.rects));
  return { rect: out, guides, spacing: spacingMarkers(out, targets.siblings) };
}
