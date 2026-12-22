import { describe, expect, it } from "vitest";
import { checkStatus, healthUrl } from "./status.ts";

describe("healthUrl", () => {
  it("turns worker URLs into health checks", () => {
    expect(healthUrl("ws://127.0.0.1:8787")).toBe("http://127.0.0.1:8787/health");
    expect(healthUrl("wss://rt.example.com/rooms?x=1")).toBe("https://rt.example.com/health");
    expect(healthUrl("http://127.0.0.1:8789")).toBe("http://127.0.0.1:8789/health");
  });
});

describe("checkStatus", () => {
  it("reports each part up, down or not configured, without error text", async () => {
    const env = {
      DB: { prepare: () => ({ first: async () => ({ one: 1 }) }) },
      CONFIG: {
        get: async () => {
          throw new Error("secret detail");
        },
      },
      ZEROCANVAS_REALTIME_URL: "ws://rt.test",
      ZEROCANVAS_AGENT_URL: "ws://agent.test",
    };
    const fetcher = (async (url: string) =>
      new Response("", { status: url.includes("agent") ? 500 : 200 })) as unknown as typeof fetch;
    const report = await checkStatus(env, fetcher, new Date("2026-12-05T00:00:00Z"));
    const by = Object.fromEntries(report.components.map((c) => [c.id, c.status]));
    expect(by).toEqual({
      database: "up",
      config: "down",
      files: "not configured",
      realtime: "up",
      agent: "down",
      mcp: "not configured",
      sites: "not configured",
    });
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain("secret detail");
  });

  it("is ok when nothing is down", async () => {
    const report = await checkStatus({
      DB: { prepare: () => ({ first: async () => null }) },
    });
    expect(report.ok).toBe(true);
  });
});
