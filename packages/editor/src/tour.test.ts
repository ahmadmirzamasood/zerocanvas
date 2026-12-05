import { describe, expect, it } from "vitest";
import { markTourSeen, placeCard, TOUR_STEPS, TOUR_STORAGE_KEY, tourSeen } from "./tour.ts";

const memory = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
};

describe("editor tour", () => {
  it("points each step at a different area", () => {
    const targets = TOUR_STEPS.map((s) => s.target);
    expect(new Set(targets).size).toBe(targets.length);
    for (const s of TOUR_STEPS) expect(s.body.length).toBeLessThan(200);
  });

  it("remembers in this browser that the tour was seen", () => {
    const storage = memory();
    expect(tourSeen(storage)).toBe(false);
    markTourSeen(storage);
    expect(tourSeen(storage)).toBe(true);
    expect(storage.getItem(TOUR_STORAGE_KEY)).toBe("seen");
  });

  it("offers the tour again when storage is blocked, without throwing", () => {
    const blocked = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(tourSeen(blocked)).toBe(false);
    expect(() => markTourSeen(blocked)).not.toThrow();
    expect(tourSeen(null)).toBe(false);
  });
});

describe("placeCard", () => {
  const card = { width: 320, height: 180 };
  const viewport = { width: 1280, height: 800 };

  it("puts the card to the right of a narrow panel on the left", () => {
    expect(placeCard({ top: 44, left: 0, width: 256, height: 756 }, card, viewport)).toEqual({
      top: 332,
      left: 268,
    });
  });

  it("puts it to the left of a panel on the right", () => {
    const at = placeCard({ top: 44, left: 1000, width: 280, height: 756 }, card, viewport);
    expect(at.left).toBe(1000 - 12 - 320);
  });

  it("puts it below a control in the top bar", () => {
    const at = placeCard({ top: 6, left: 1100, width: 170, height: 32 }, card, viewport);
    expect(at).toEqual({ top: 50, left: 1280 - 320 - 8 });
  });

  it("keeps it inside a target that fills the screen, and inside the viewport", () => {
    const at = placeCard({ top: 44, left: 0, width: 1280, height: 756 }, card, viewport);
    expect(at.top + card.height).toBeLessThanOrEqual(800 - 8);
    expect(at.left).toBe((1280 - 320) / 2);
  });

  it("centers it when the target isn't on screen", () => {
    expect(placeCard(null, card, viewport)).toEqual({ top: 310, left: 480 });
  });
});
