import type { DesktopUsageResponse, UsageStatus } from "@zerocanvas/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesktopUsageContent } from "./desktop-usage-section.tsx";
import { UsagePanel } from "./usage-panel.tsx";

const HOSTED_USAGE: UsageStatus = {
  plan: "free",
  planName: "Free",
  period: "2026-W50",
  resetsAt: "2026-12-14T00:00:00.000Z",
  meters: [
    {
      id: "mcp-calls",
      label: "Weekly MCP calls",
      used: 42,
      limit: 150,
      unit: "count",
      weekly: true,
      level: "ok",
    },
    {
      id: "projects",
      label: "Projects",
      used: 1,
      limit: 3,
      unit: "count",
      weekly: false,
      level: "ok",
    },
  ],
};

const DESKTOP_USAGE: DesktopUsageResponse = {
  fetchedAt: "2026-12-12T12:00:00.000Z",
  snapshots: [
    {
      provider: "claudeAgent",
      instanceId: "work",
      status: "ok",
      fetchedAt: "2026-12-12T12:00:00.000Z",
      windows: [
        {
          id: "5h",
          label: "5-hour window",
          usedPercent: 35,
          resetAt: "2026-12-12T17:00:00.000Z",
        },
      ],
      extraCreditsRemaining: 14.5,
    },
    {
      provider: "claudeAgent",
      instanceId: "personal",
      status: "ok",
      fetchedAt: "2026-12-12T12:00:00.000Z",
      windows: [
        {
          id: "5h",
          label: "5-hour window",
          usedPercent: 92,
          resetAt: "2026-12-12T15:00:00.000Z",
        },
      ],
    },
    {
      provider: "codex",
      status: "needs-auth",
      fetchedAt: "2026-12-12T12:00:00.000Z",
      detail: "Sign in with `codex login` to view usage.",
      windows: [],
    },
  ],
  analytics: {
    periodDays: 30,
    updatedAt: "2026-12-12T12:00:00.000Z",
    totals: {
      inputTokens: 120_000,
      outputTokens: 15_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 5_000,
      totalTokens: 180_000,
      estimatedCostUsd: 0.625,
      turnCount: 6,
    },
    byProvider: [
      {
        provider: "claudeAgent",
        inputTokens: 120_000,
        outputTokens: 15_000,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 5_000,
        totalTokens: 180_000,
        estimatedCostUsd: 0.625,
        turnCount: 6,
      },
    ],
    byModel: [
      {
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        instanceId: "work",
        inputTokens: 120_000,
        outputTokens: 15_000,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 5_000,
        totalTokens: 180_000,
        estimatedCostUsd: 0.625,
        turnCount: 6,
        lastUsedAt: "2026-12-12T11:55:00.000Z",
      },
    ],
  },
};

describe("Settings -> Usage desktop integration (P11-6)", () => {
  it("keeps hosted web Settings -> Usage unchanged without desktop bridge", () => {
    const html = renderToStaticMarkup(<UsagePanel initial={HOSTED_USAGE} />);
    expect(html).toContain("Weekly MCP calls");
    expect(html).toContain("42 of 150");
    expect(html).not.toContain("desktop-usage-section");
    expect(html).not.toContain("Local agent usage");
  });

  it("renders multi-account provider quotas and local token/cost analytics in desktop mode", () => {
    const html = renderToStaticMarkup(
      <DesktopUsageContent data={DESKTOP_USAGE} onRefresh={() => {}} />,
    );
    expect(html).toContain("desktop-usage-section");
    expect(html).toContain("Claude (work)");
    expect(html).toContain("Claude (personal)");
    expect(html).toContain("35% used");
    expect(html).toContain("92% used");
    expect(html).toContain("$14.50");
    expect(html).toContain("Sign in required");
    expect(html).toContain("desktop-token-analytics");
    expect(html).toContain("180,000 tokens");
    expect(html).toContain("claude-sonnet-5");
    expect(html).toContain("$0.63");
  });

  it("says what the estimate covers and that it isn't a bill (P11-23)", () => {
    const html = renderToStaticMarkup(<DesktopUsageContent data={DESKTOP_USAGE} />);
    expect(html).toContain("Agent use in ZeroCanvas, last 30 days");
    expect(html).toContain("not a bill");
  });

  it("hides totals from an app version that counted all agent use on the computer (P11-23)", () => {
    const { periodDays: _, ...analytics } = DESKTOP_USAGE.analytics;
    const html = renderToStaticMarkup(
      <DesktopUsageContent data={{ ...DESKTOP_USAGE, analytics }} />,
    );
    expect(html).not.toContain("180,000 tokens");
    expect(html).toContain("Install the latest ZeroCanvas app");
  });

  it("says why an installed agent has no plan limits to show (P11-23)", () => {
    const detail = "This version of Claude Code doesn't report usage.";
    const html = renderToStaticMarkup(
      <DesktopUsageContent
        data={{
          ...DESKTOP_USAGE,
          snapshots: [
            {
              provider: "claudeAgent",
              status: "unavailable",
              fetchedAt: "2026-12-12T12:00:00.000Z",
              detail,
              windows: [],
            },
          ],
        }}
      />,
    );
    expect(html).not.toContain("detected yet");
    expect(html).toContain("Claude: This version of Claude Code doesn&#x27;t report usage.");
  });
});
