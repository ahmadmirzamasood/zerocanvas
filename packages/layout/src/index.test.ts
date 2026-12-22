import { describe, expect, it } from "vitest";
import {
  containsPoint,
  intersectRect,
  rectCenter,
  rectFromPoints,
  rectsTouch,
  unionRects,
} from "./index.ts";

describe("geometry", () => {
  it("unions rectangles", () => {
    expect(unionRects([])).toBeNull();
    expect(
      unionRects([
        { x: 0, y: 10, width: 10, height: 10 },
        { x: 20, y: 0, width: 5, height: 5 },
      ]),
    ).toEqual({ x: 0, y: 0, width: 25, height: 20 });
  });

  it("tests containment edges inclusively and finds centers", () => {
    const r = { x: 0, y: 0, width: 10, height: 20 };
    expect(containsPoint(r, { x: 10, y: 20 })).toBe(true);
    expect(containsPoint(r, { x: 10.1, y: 0 })).toBe(false);
    expect(rectCenter(r)).toEqual({ x: 5, y: 10 });
  });

  it("builds a rectangle from two corners in any drag direction", () => {
    const want = { x: 10, y: 20, width: 30, height: 40 };
    expect(rectFromPoints({ x: 10, y: 20 }, { x: 40, y: 60 })).toEqual(want);
    expect(rectFromPoints({ x: 40, y: 60 }, { x: 10, y: 20 })).toEqual(want);
    expect(rectFromPoints({ x: 40, y: 20 }, { x: 10, y: 60 })).toEqual(want);
  });

  it("intersects rectangles, or null when they don't overlap", () => {
    const a = { x: 0, y: 0, width: 100, height: 50 };
    expect(intersectRect(a, { x: 80, y: 40, width: 50, height: 50 })).toEqual({
      x: 80,
      y: 40,
      width: 20,
      height: 10,
    });
    expect(intersectRect(a, { x: 101, y: 0, width: 5, height: 5 })).toBeNull();
    // Sharing only an edge is a zero-width overlap, not nothing.
    expect(intersectRect(a, { x: 100, y: 0, width: 5, height: 5 })).toEqual({
      x: 100,
      y: 0,
      width: 0,
      height: 5,
    });
  });

  it("rectangles touch when they overlap or share an edge (touch, not containment)", () => {
    const a = { x: 0, y: 0, width: 100, height: 50 };
    expect(rectsTouch(a, { x: 90, y: 40, width: 50, height: 50 })).toBe(true);
    expect(rectsTouch(a, { x: 10, y: 10, width: 5, height: 5 })).toBe(true);
    expect(rectsTouch(a, { x: 100, y: 50, width: 5, height: 5 })).toBe(true);
    expect(rectsTouch(a, { x: 100.5, y: 0, width: 5, height: 5 })).toBe(false);
    // A flat (zero-height) box still touches what it crosses.
    expect(rectsTouch(a, { x: -10, y: 20, width: 30, height: 0 })).toBe(true);
  });
});
