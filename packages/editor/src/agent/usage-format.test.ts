import type { ProviderUsageSnapshot } from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import { buildUsageCapsules, formatResetCountdown, usageSeverity } from "./usage-format.ts";

describe("usageSeverity", () => {
  it("classifies ok, warn, and full thresholds", () => {
    expect(usageSeverity(0)).toBe("ok");
    expect(usageSeverity(79.9)).toBe("ok");
    expect(usageSeverity(80)).toBe("warn");
    expect(usageSeverity(94.9)).toBe("warn");
    expect(usageSeverity(95)).toBe("full");
    expect(usageSeverity(100)).toBe("full");
  });
});

describe("formatResetCountdown", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");

  it("handles null, invalid, and elapsed timestamps", () => {
    expect(formatResetCountdown(null, now)).toBeNull();
    expect(formatResetCountdown("not-a-date", now)).toBeNull();
    expect(formatResetCountdown("2026-12-12T12:00:00.000Z", now)).toBe("now");
    expect(formatResetCountdown("2026-12-12T11:55:00.000Z", now)).toBe("now");
  });

  it("formats seconds, minutes, hours, and days concisely", () => {
    expect(formatResetCountdown("2026-12-12T12:00:42.000Z", now)).toBe("42s");
    expect(formatResetCountdown("2026-12-12T12:05:00.000Z", now)).toBe("5m");
    expect(formatResetCountdown("2026-12-12T12:05:19.000Z", now)).toBe("5m 19s");
    expect(formatResetCountdown("2026-12-12T14:30:00.000Z", now)).toBe("2h 30m");
    expect(formatResetCountdown("2026-12-14T15:00:00.000Z", now)).toBe("2d 3h");
  });
});

describe("buildUsageCapsules", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");

  it("extracts window pills and auth/error status pills while skipping unavailable", () => {
    const snapshots: ProviderUsageSnapshot[] = [
      {
        provider: "claudeAgent",
        status: "ok",
        fetchedAt: "2026-12-12T11:59:00.000Z",
        windows: [
          {
            id: "session",
            label: "5h",
            usedPercent: 84.4,
            resetAt: "2026-12-12T13:15:00.000Z",
          },
        ],
      },
      {
        provider: "codex",
        instanceId: "work",
        status: "needs-auth",
        fetchedAt: "2026-12-12T11:59:00.000Z",
        windows: [],
      },
      {
        provider: "opencode",
        status: "unavailable",
        fetchedAt: "2026-12-12T11:59:00.000Z",
        windows: [],
      },
    ];

    const capsules = buildUsageCapsules(snapshots, now);
    expect(capsules).toEqual([
      {
        kind: "window",
        key: "claudeAgent:session",
        provider: "claudeAgent",
        providerLabel: "Claude",
        windowLabel: "5h",
        usedPercent: 84,
        severity: "warn",
        resetLabel: "1h 15m",
      },
      {
        kind: "status",
        key: "codex:work:needs-auth",
        provider: "codex",
        providerLabel: "Codex",
        status: "needs-auth",
        detail: "Sign in required",
      },
    ]);
  });

  it("disambiguates provider labels when multiple accounts exist for the same provider", () => {
    const snapshots: ProviderUsageSnapshot[] = [
      {
        provider: "claudeAgent",
        instanceId: "work",
        status: "ok",
        fetchedAt: "2026-12-12T11:59:00.000Z",
        windows: [{ id: "5h", label: "5h", usedPercent: 25, resetAt: null }],
      },
      {
        provider: "claudeAgent",
        instanceId: "personal",
        status: "ok",
        fetchedAt: "2026-12-12T11:59:00.000Z",
        windows: [{ id: "5h", label: "5h", usedPercent: 90, resetAt: null }],
      },
    ];

    const capsules = buildUsageCapsules(snapshots, now);
    expect(capsules.map((c) => c.providerLabel)).toEqual(["Claude (work)", "Claude (personal)"]);
    expect(capsules.map((c) => c.key)).toEqual(["claudeAgent:work:5h", "claudeAgent:personal:5h"]);
  });
});
