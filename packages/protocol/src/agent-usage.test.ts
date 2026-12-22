import { describe, expect, it } from "vitest";
import {
  desktopTokenAnalyticsSummarySchema,
  desktopUsageRefreshRequestSchema,
  desktopUsageResponseSchema,
  providerDetectionStatusSchema,
  providerUsageSnapshotSchema,
  usageLimitRecoveryFieldsSchema,
  usageLimitRecoverySchema,
} from "./agent-usage.ts";

describe("agent-usage schemas", () => {
  it("validates provider detection status snapshots", () => {
    const detected = providerDetectionStatusSchema.parse({
      provider: "claudeAgent",
      installed: true,
      authenticated: true,
      version: "2.1.0",
      binaryPath: "/usr/local/bin/claude",
      accountLabel: "alex@example.com",
    });
    expect(detected.installed).toBe(true);

    const missing = providerDetectionStatusSchema.parse({
      provider: "codex",
      installed: false,
      authenticated: false,
    });
    expect(missing.binaryPath).toBeUndefined();
  });

  it("validates live provider usage snapshots with multi-account isolation", () => {
    const ok = providerUsageSnapshotSchema.parse({
      provider: "codex",
      instanceId: "acct_work_1",
      status: "ok",
      fetchedAt: "2026-12-12T10:00:00.000Z",
      windows: [
        {
          id: "5h",
          label: "5-hour window",
          usedPercent: 42,
          resetAt: "2026-12-12T15:00:00.000Z",
        },
        {
          id: "weekly",
          label: "Weekly window",
          usedPercent: 18.5,
          resetAt: "2026-12-14T00:00:00.000Z",
        },
      ],
      extraCreditsRemaining: 25,
    });
    expect(ok.windows).toHaveLength(2);

    const needsAuth = providerUsageSnapshotSchema.parse({
      provider: "claudeAgent",
      status: "needs-auth",
      fetchedAt: "2026-12-12T10:00:00.000Z",
      detail: "Sign in with `claude auth login` to see usage.",
      windows: [],
    });
    expect(needsAuth.status).toBe("needs-auth");

    // Rejects out-of-range percentage
    expect(
      providerUsageSnapshotSchema.safeParse({
        provider: "codex",
        status: "ok",
        fetchedAt: "2026-12-12T10:00:00.000Z",
        windows: [{ id: "5h", label: "5h", usedPercent: 150, resetAt: null }],
      }).success,
    ).toBe(false);
  });

  it("validates usage-limit recovery records and cancellation fences", () => {
    const recovery = usageLimitRecoverySchema.parse({
      id: "rec_1",
      turnId: "turn_42",
      resetAt: "2026-12-12T15:00:00.000Z",
      autoResume: true,
      state: "waiting",
      provider: "claudeAgent",
      providerInstanceId: "acct_personal",
      model: "claude-sonnet-5",
      bindingKey: "sha256:abc123",
      recoveryIdentity: "recid:def456",
      policyEpoch: 3,
    });
    expect(recovery.state).toBe("waiting");
    expect(recovery.recoveryIdentity).toBe("recid:def456");

    const fields = usageLimitRecoveryFieldsSchema.parse({
      usageLimitRecoverySource: {
        admissionSequence: 1,
        turnId: "turn_42",
        bindingKey: "sha256:abc123",
        recoveryIdentity: "recid:def456",
        policyEpoch: 3,
      },
      usageLimitRecovery: recovery,
      usageLimitRecoveryCancelledTurnId: null,
      usageLimitRecoveryCancelledAt: null,
      usageLimitRecoveryLastResetAt: "2026-12-12T15:00:00.000Z",
    });
    expect(fields.usageLimitRecovery?.turnId).toBe("turn_42");

    // Rejects invalid ISO datetime
    expect(
      usageLimitRecoverySchema.safeParse({
        ...recovery,
        resetAt: "not-a-date",
      }).success,
    ).toBe(false);
  });

  it("validates desktop token analytics and usage responses", () => {
    const analytics = desktopTokenAnalyticsSummarySchema.parse({
      totals: {
        inputTokens: 12_000,
        outputTokens: 3_500,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 500,
        totalTokens: 20_000,
        estimatedCostUsd: 0.145,
        turnCount: 4,
      },
      byProvider: [
        {
          provider: "claudeAgent",
          inputTokens: 12_000,
          outputTokens: 3_500,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 500,
          totalTokens: 20_000,
          estimatedCostUsd: 0.145,
          turnCount: 4,
        },
      ],
      byModel: [
        {
          provider: "claudeAgent",
          model: "claude-sonnet-5",
          instanceId: "work",
          inputTokens: 12_000,
          outputTokens: 3_500,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 500,
          totalTokens: 20_000,
          estimatedCostUsd: 0.145,
          turnCount: 4,
          lastUsedAt: "2026-12-12T10:05:00.000Z",
        },
      ],
      updatedAt: "2026-12-12T10:05:00.000Z",
    });

    const response = desktopUsageResponseSchema.parse({
      snapshots: [
        {
          provider: "claudeAgent",
          instanceId: "work",
          status: "ok",
          fetchedAt: "2026-12-12T10:05:00.000Z",
          windows: [
            {
              id: "5h",
              label: "5-hour window",
              usedPercent: 32,
              resetAt: "2026-12-12T15:00:00.000Z",
            },
          ],
        },
      ],
      analytics,
      fetchedAt: "2026-12-12T10:05:00.000Z",
    });
    expect(response.analytics.byModel[0]?.instanceId).toBe("work");

    const refresh = desktopUsageRefreshRequestSchema.parse({
      provider: "codex",
      instanceId: "personal",
      force: true,
    });
    expect(refresh.force).toBe(true);

    // Rejects negative token counts
    expect(
      desktopTokenAnalyticsSummarySchema.safeParse({
        ...analytics,
        totals: { ...analytics.totals, inputTokens: -1 },
      }).success,
    ).toBe(false);
  });
});
