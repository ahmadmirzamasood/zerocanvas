import { describe, expect, it } from "vitest";
import { meterMcpCall, type UsageStore } from "./meter.ts";

function store(): UsageStore & { rows: Map<string, number> } {
  const rows = new Map<string, number>();
  return {
    rows,
    async incrementWithinLimit(period, metric, by, max) {
      const key = `${period}|${metric}`;
      const next = (rows.get(key) ?? 0) + by;
      if (next > max) return null;
      rows.set(key, next);
      return next;
    },
  };
}

describe("MCP metering", () => {
  it("rate-limits per client and minute (Free: 20)", async () => {
    const s = store();
    const now = new Date("2026-11-29T10:15:30Z");
    for (let i = 0; i < 20; i++)
      expect(
        (await meterMcpCall(s, { plan: "free", clientId: "a", tool: "get_project", now })).ok,
      ).toBe(true);
    const blocked = await meterMcpCall(s, {
      plan: "free",
      clientId: "a",
      tool: "get_project",
      now,
    });
    expect(blocked).toMatchObject({ ok: false, retryAfterSeconds: 30 });
    // Another client and the next minute have their own buckets.
    expect(
      (await meterMcpCall(s, { plan: "free", clientId: "b", tool: "get_project", now })).ok,
    ).toBe(true);
    const later = new Date("2026-11-29T10:16:01Z");
    expect(
      (await meterMcpCall(s, { plan: "free", clientId: "a", tool: "get_project", now: later })).ok,
    ).toBe(true);
  });

  it("counts screenshots as 5 calls on Free and 2 on Pro, and stops at the weekly quota", async () => {
    const s = store();
    const now = new Date("2026-11-29T10:15:00Z");
    expect(await meterMcpCall(s, { plan: "free", clientId: "a", tool: "screenshot", now })).toEqual(
      { ok: true, cost: 5 },
    );
    expect(await meterMcpCall(s, { plan: "pro", clientId: "a", tool: "screenshot", now })).toEqual({
      ok: true,
      cost: 2,
    });
    // 2026-11-29 is a Sunday: its usage week started on Monday 2026-11-23.
    s.rows.set("2026-11-23|mcp_calls", 149);
    expect(
      (await meterMcpCall(s, { plan: "free", clientId: "c", tool: "get_project", now })).ok,
    ).toBe(true);
    const out = await meterMcpCall(s, { plan: "free", clientId: "c", tool: "get_project", now });
    expect(out).toMatchObject({ ok: false, message: expect.stringContaining("150 MCP calls") });
    expect(out).toMatchObject({ message: expect.stringContaining("Monday") });
  });

  it("starts a new quota on Monday", async () => {
    const s = store();
    s.rows.set("2026-11-23|mcp_calls", 150);
    const sunday = new Date("2026-11-29T23:59:00Z");
    const monday = new Date("2026-11-30T00:00:00Z");
    expect(
      (await meterMcpCall(s, { plan: "free", clientId: "a", tool: "get_project", now: sunday })).ok,
    ).toBe(false);
    expect(
      (await meterMcpCall(s, { plan: "free", clientId: "a", tool: "get_project", now: monday })).ok,
    ).toBe(true);
    expect(s.rows.get("2026-11-30|mcp_calls")).toBe(1);
  });
});
