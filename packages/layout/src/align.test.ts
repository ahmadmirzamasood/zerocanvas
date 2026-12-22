import { describe, expect, it } from "vitest";
import { ALIGN_MODES, alignRects, boundsOf, distributeRects } from "./align.ts";

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const A = r(10, 20, 30, 40);
const B = r(100, 5, 50, 10);
const C = r(60, 70, 20, 20);

describe("boundsOf", () => {
  it("surrounds every rectangle", () => {
    expect(boundsOf([A, B, C])).toEqual(r(10, 5, 140, 85));
    expect(boundsOf([A])).toEqual(A);
    expect(boundsOf([])).toBeNull();
  });
});

describe("alignRects", () => {
  const to = boundsOf([A, B, C]) ?? r(0, 0, 0, 0);
  const expected = {
    left: [10, 10, 10],
    center: [65, 55, 70],
    right: [120, 100, 130],
    top: [5, 5, 5],
    middle: [27.5, 42.5, 37.5],
    bottom: [50, 80, 70],
  } as const;
  for (const mode of ALIGN_MODES) {
    it(`aligns ${mode} to the bounds and keeps sizes`, () => {
      const out = alignRects([A, B, C], mode, to);
      const horizontal = mode === "left" || mode === "center" || mode === "right";
      expect(out.map((o) => (horizontal ? o.x : o.y))).toEqual(expected[mode]);
      // The other axis and the sizes don't change.
      expect(out.map((o) => (horizontal ? o.y : o.x))).toEqual(
        [A, B, C].map((o) => (horizontal ? o.y : o.x)),
      );
      expect(out.map((o) => [o.width, o.height])).toEqual(
        [A, B, C].map((o) => [o.width, o.height]),
      );
    });
  }

  it("aligns one layer to its parent", () => {
    const parent = r(0, 0, 400, 200);
    expect(alignRects([A], "center", parent)[0]).toEqual(r(185, 20, 30, 40));
    expect(alignRects([A], "bottom", parent)[0]).toEqual(r(10, 160, 30, 40));
  });

  it("is idempotent", () => {
    const once = alignRects([A, B, C], "right", r(0, 0, 300, 300));
    expect(alignRects(once, "right", r(0, 0, 300, 300))).toEqual(once);
  });
});

describe("distributeRects", () => {
  it("makes horizontal gaps equal and keeps the outer layers in place", () => {
    const out = distributeRects(
      [r(0, 0, 10, 10), r(70, 0, 10, 10), r(20, 0, 30, 10)],
      "horizontal",
    );
    // Order by x: 0 (w10), 20 (w30), 70 (w10). Span 80, sizes 50 → gap 15.
    expect(out.map((o) => o.x)).toEqual([0, 70, 25]);
  });

  it("makes vertical gaps equal and returns rectangles in input order", () => {
    const out = distributeRects([r(0, 100, 5, 20), r(0, 0, 5, 10), r(0, 30, 5, 10)], "vertical");
    // Order by y: 0 (h10), 30 (h10), 100 (h20). Span 120, sizes 40 → gap 40.
    expect(out.map((o) => o.y)).toEqual([100, 0, 50]);
  });

  it("allows negative gaps when layers overlap", () => {
    const out = distributeRects([r(0, 0, 50, 5), r(10, 0, 50, 5), r(30, 0, 50, 5)], "horizontal");
    expect(out.map((o) => o.x)).toEqual([0, 15, 30]);
  });

  it("leaves fewer than three rectangles alone", () => {
    expect(distributeRects([A, B], "horizontal")).toEqual([A, B]);
  });

  it("is idempotent", () => {
    const once = distributeRects([A, B, C], "horizontal");
    expect(distributeRects(once, "horizontal")).toEqual(once);
  });
});
