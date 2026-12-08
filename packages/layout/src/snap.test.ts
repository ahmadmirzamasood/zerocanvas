/**
 * Equal-spacing snapping (P4B-8): a moved or resized layer snaps to a gap that already exists
 * between its siblings (or to the middle of two neighbours), and reports the spacing markers.
 */
import { describe, expect, it } from "vitest";
import { siblingGaps, snapMove, snapResize, snapTargets, spacingMarkers } from "./snap.ts";

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const parent = r(0, 0, 400, 300);

describe("siblingGaps", () => {
  it("lists the gaps between neighbours that share the cross axis", () => {
    const a = r(0, 0, 50, 50);
    const b = r(70, 0, 50, 50);
    const c = r(150, 10, 50, 50);
    // Below the row: shares no vertical extent with it, so it has no horizontal neighbour.
    const d = r(80, 200, 50, 50);
    expect(siblingGaps([c, a, d, b], "x").map((g) => g.gap)).toEqual([20, 30]);
    // Vertically, only `b` and `d` share horizontal extent.
    expect(siblingGaps([a, b, c, d], "y").map((g) => g.gap)).toEqual([150]);
  });

  it("skips overlapping and touching layers", () => {
    expect(siblingGaps([r(0, 0, 50, 50), r(40, 0, 50, 50), r(90, 0, 50, 50)], "x")).toEqual([]);
  });
});

describe("snapMove with equal spacing", () => {
  const a = r(0, 0, 50, 50);
  const b = r(70, 0, 50, 50);

  it("snaps after the last sibling at the gap the row already uses", () => {
    const { rect, spacing } = snapMove(r(143, 10, 50, 50), snapTargets(parent, [a, b]), 5);
    expect(rect).toEqual(r(140, 10, 50, 50));
    expect(spacing).toEqual([
      { axis: "x", from: 50, to: 70, at: 25, gap: 20 },
      { axis: "x", from: 120, to: 140, at: 30, gap: 20 },
    ]);
  });

  it("snaps before the first sibling", () => {
    const row = [r(100, 0, 50, 50), r(170, 0, 50, 50)];
    const { rect, spacing } = snapMove(r(33, 10, 50, 50), snapTargets(parent, row), 5);
    expect(rect.x).toBe(30);
    expect(spacing.map((s) => [s.from, s.to])).toEqual([
      [80, 100],
      [150, 170],
    ]);
  });

  it("centres between two neighbours so both gaps are equal", () => {
    const row = [r(0, 0, 50, 50), r(150, 0, 50, 50)];
    const { rect, spacing } = snapMove(r(73, 10, 50, 50), snapTargets(parent, row), 5);
    expect(rect.x).toBe(75);
    expect(spacing).toEqual([
      { axis: "x", from: 50, to: 75, at: 30, gap: 25 },
      { axis: "x", from: 125, to: 150, at: 30, gap: 25 },
    ]);
  });

  it("works vertically in a column", () => {
    const column = [r(10, 0, 100, 40), r(10, 64, 100, 40)];
    const { rect, spacing } = snapMove(r(30, 131, 100, 30), snapTargets(parent, column), 5);
    expect(rect).toEqual(r(30, 128, 100, 30));
    expect(spacing.map((s) => [s.axis, s.gap])).toEqual([
      ["y", 24],
      ["y", 24],
    ]);
  });

  it("marks every equal gap in the row", () => {
    const row = [r(0, 0, 40, 40), r(60, 0, 40, 40), r(120, 0, 40, 40)];
    const { rect, spacing } = snapMove(r(178, 10, 40, 40), snapTargets(parent, row), 5);
    expect(rect.x).toBe(180);
    expect(spacing.map((s) => s.from)).toEqual([40, 100, 160]);
  });

  it("leaves the layer alone outside the threshold", () => {
    expect(snapMove(r(160, 10, 50, 50), snapTargets(parent, [a, b]), 5)).toEqual({
      rect: r(160, 10, 50, 50),
      guides: [],
      spacing: [],
    });
  });

  it("ignores siblings that share no cross extent with the layer", () => {
    // Same x as the snapping case above, but far below the row.
    const { rect, spacing } = snapMove(r(143, 200, 50, 50), snapTargets(parent, [a, b]), 5);
    expect(rect.x).toBe(143);
    expect(spacing).toEqual([]);
  });

  it("doesn't snap to a gap that a sibling in between would break", () => {
    // A–B is 20 and B–C is 80. Moving to 130 would be "80 after A", but B sits between them,
    // so the real gaps there (10 and 50) match nothing.
    const row = [r(0, 0, 50, 50), r(70, 0, 50, 50), r(200, 0, 50, 50)];
    const { rect, spacing } = snapMove(r(131, 10, 20, 50), snapTargets(parent, row), 5);
    expect(rect.x).toBe(131);
    expect(spacing).toEqual([]);
  });

  it("prefers whichever of edge and spacing snapping is closer", () => {
    // Spacing wants 140 (3 px away); the right edge reaches the parent's center (200) 1 px away.
    const edge = snapMove(r(143, 10, 56, 50), snapTargets(parent, [a, b]), 5);
    expect(edge.rect.x).toBe(144);
    expect(edge.guides.map((g) => g.at)).toEqual([200]);
    expect(edge.spacing).toEqual([]);
    // Spacing 1 px away (141 → 140) beats the parent's center 3 px away (197 → 200).
    const spacing = snapMove(r(141, 10, 56, 50), snapTargets(parent, [a, b]), 5);
    expect(spacing.rect.x).toBe(140);
    expect(spacing.guides).toEqual([]);
    expect(spacing.spacing).toHaveLength(2);
  });
});

describe("snapResize with equal spacing", () => {
  it("snaps a dragged right edge to the gap before the next sibling", () => {
    const row = [r(100, 0, 50, 50), r(170, 0, 50, 50)];
    const { rect, spacing } = snapResize(
      r(0, 0, 77, 50),
      { right: true },
      snapTargets(parent, row),
      5,
    );
    expect(rect).toEqual(r(0, 0, 80, 50));
    expect(spacing.map((s) => [s.from, s.to])).toEqual([
      [80, 100],
      [150, 170],
    ]);
  });

  it("snaps a dragged left edge to match the gap on the other side", () => {
    const row = [r(0, 0, 50, 50), r(170, 0, 50, 50)];
    const { rect, spacing } = snapResize(
      r(73, 0, 77, 50),
      { left: true },
      snapTargets(parent, row),
      5,
    );
    expect(rect).toEqual(r(70, 0, 80, 50));
    expect(spacing.map((s) => s.gap)).toEqual([20, 20]);
  });

  it("only moves the dragged edge", () => {
    const row = [r(0, 0, 50, 50), r(70, 0, 50, 50)];
    // The bottom edge is dragged; the x gap to the row would match, but x isn't being resized.
    const { rect } = snapResize(r(143, 0, 50, 77), { bottom: true }, snapTargets(parent, row), 5);
    expect(rect.x).toBe(143);
  });
});

describe("spacingMarkers", () => {
  it("reports nothing when the layer's gaps match no other gap", () => {
    expect(spacingMarkers(r(150, 0, 50, 50), [r(0, 0, 50, 50), r(70, 0, 50, 50)])).toEqual([]);
  });

  it("allows half a pixel of rounding in measured boxes", () => {
    const markers = spacingMarkers(r(140.3, 0, 50, 50), [r(0, 0, 50, 50), r(70, 0, 50, 50)]);
    expect(markers.map((s) => s.gap)).toEqual([20, 20.3]);
  });
});
