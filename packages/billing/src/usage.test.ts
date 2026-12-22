import { describe, expect, it } from "vitest";
import { UNLIMITED } from "./plans.ts";
import { nextPeriodStart, usageLevel } from "./usage.ts";

describe("usageLevel", () => {
  it("warns from 80% and is full at 100%", () => {
    expect(usageLevel(0, 30)).toBe("ok");
    expect(usageLevel(23, 30)).toBe("ok");
    expect(usageLevel(24, 30)).toBe("warn");
    expect(usageLevel(29, 30)).toBe("warn");
    expect(usageLevel(30, 30)).toBe("full");
    expect(usageLevel(31, 30)).toBe("full");
  });

  it("never warns for an unlimited or zero limit", () => {
    expect(usageLevel(1e9, UNLIMITED)).toBe("ok");
    expect(usageLevel(5, 0)).toBe("ok");
  });
});

describe("nextPeriodStart", () => {
  it("is next Monday at 00:00 UTC, across years", () => {
    expect(nextPeriodStart(new Date("2026-12-07T00:00:00Z")).toISOString()).toBe(
      "2026-12-14T00:00:00.000Z",
    );
    expect(nextPeriodStart(new Date("2026-12-13T23:59:00Z")).toISOString()).toBe(
      "2026-12-14T00:00:00.000Z",
    );
    expect(nextPeriodStart(new Date("2026-12-31T10:00:00Z")).toISOString()).toBe(
      "2027-01-04T00:00:00.000Z",
    );
  });
});
