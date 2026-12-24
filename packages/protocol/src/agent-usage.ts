/**
 * Desktop local-agent detection, live provider usage snapshots, and automatic rate-limit
 * recovery contracts (P11-1, `docs/engineering/DESKTOP_AGENTS.md §3, §6`).
 */
import { z } from "zod";
import { agentProviderSchema } from "./agent-models.ts";

const nonEmpty = z.string().trim().min(1).max(256);
const isoDateTime = z.iso.datetime({ offset: true });

export const providerInstanceIdSchema = nonEmpty;
export type ProviderInstanceId = z.infer<typeof providerInstanceIdSchema>;

export const providerDetectionStatusSchema = z.strictObject({
  provider: agentProviderSchema,
  installed: z.boolean(),
  authenticated: z.boolean(),
  version: z.string().trim().min(1).max(64).optional(),
  binaryPath: z.string().trim().min(1).max(512).optional(),
  accountLabel: z.string().trim().min(1).max(200).optional(),
  error: z.string().trim().min(1).max(500).optional(),
  /** Why an installed agent can't be used: sign in, fix the install, or not supported yet. */
  problem: z.enum(["signed-out", "unavailable", "unsupported"]).optional(),
});
export type ProviderDetectionStatus = z.infer<typeof providerDetectionStatusSchema>;

export const PROVIDER_USAGE_STATUSES = ["ok", "needs-auth", "unavailable", "error"] as const;
export const providerUsageStatusSchema = z.enum(PROVIDER_USAGE_STATUSES);
export type ProviderUsageStatus = z.infer<typeof providerUsageStatusSchema>;

export const providerUsageWindowSchema = z.strictObject({
  id: nonEmpty,
  label: nonEmpty,
  usedPercent: z.number().min(0).max(100),
  resetAt: isoDateTime.nullable(),
});
export type ProviderUsageWindow = z.infer<typeof providerUsageWindowSchema>;

export const providerUsageSnapshotSchema = z.strictObject({
  provider: agentProviderSchema,
  /** Stable local account route; omitted when the provider has a single default account. */
  instanceId: nonEmpty.optional(),
  status: providerUsageStatusSchema,
  fetchedAt: isoDateTime,
  detail: z.string().trim().min(1).max(500).optional(),
  windows: z.array(providerUsageWindowSchema).max(16),
  extraCreditsRemaining: z.number().min(0).optional(),
});
export type ProviderUsageSnapshot = z.infer<typeof providerUsageSnapshotSchema>;

export const providerUsageLimitSchema = z.strictObject({
  resetAt: isoDateTime.nullable(),
});
export type ProviderUsageLimit = z.infer<typeof providerUsageLimitSchema>;

export const USAGE_LIMIT_RECOVERY_STATES = ["waiting", "resuming"] as const;

export const usageLimitRecoverySchema = z.strictObject({
  id: nonEmpty,
  turnId: nonEmpty,
  resetAt: isoDateTime,
  autoResume: z.literal(true),
  state: z.enum(USAGE_LIMIT_RECOVERY_STATES).optional(),
  resumedTurnId: nonEmpty.optional(),
  provider: agentProviderSchema,
  providerInstanceId: nonEmpty,
  model: z.string().max(128),
  /** Opaque, non-secret fingerprint of the account and launch configuration. */
  bindingKey: nonEmpty,
  /** Opaque identity binding this recovery record to a specific session, turn, and binding. */
  recoveryIdentity: nonEmpty.optional(),
  policyEpoch: z.number().int().min(0),
  goalStartedAt: isoDateTime.nullable().optional(),
  goalPausedAt: isoDateTime.nullable().optional(),
});
export type UsageLimitRecovery = z.infer<typeof usageLimitRecoverySchema>;

export const usageLimitRecoverySourceSchema = z.strictObject({
  admissionSequence: z.number().int().min(0).optional(),
  turnId: nonEmpty,
  bindingKey: nonEmpty,
  recoveryIdentity: nonEmpty.optional(),
  policyEpoch: z.number().int().min(0),
});
export type UsageLimitRecoverySource = z.infer<typeof usageLimitRecoverySourceSchema>;

export const usageLimitRecoveryFieldsSchema = z.strictObject({
  usageLimitRecoverySource: usageLimitRecoverySourceSchema.nullable().optional(),
  usageLimitRecovery: usageLimitRecoverySchema.nullable().optional(),
  /** A user Stop before terminal failure must prevent that same turn from arming later. */
  usageLimitRecoveryCancelledTurnId: nonEmpty.nullable().optional(),
  usageLimitRecoveryCancelledAt: isoDateTime.nullable().optional(),
  usageLimitRecoveryLastResetAt: isoDateTime.nullable().optional(),
});
export type UsageLimitRecoveryFields = z.infer<typeof usageLimitRecoveryFieldsSchema>;

/** Token usage reported for a single provider turn or transcript entry (P11-6). */
export const turnTokenUsageSchema = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0).optional(),
  cacheWriteTokens: z.number().int().min(0).optional(),
  estimatedCostUsd: z.number().min(0).optional(),
});
export type TurnTokenUsage = z.infer<typeof turnTokenUsageSchema>;

const tokenCountersShape = {
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0),
  cacheWriteTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  estimatedCostUsd: z.number().min(0),
  turnCount: z.number().int().min(0),
} as const;

export const tokenUsageTotalsSchema = z.strictObject(tokenCountersShape);
export type TokenUsageTotals = z.infer<typeof tokenUsageTotalsSchema>;

export const providerTokenAnalyticsSchema = z.strictObject({
  provider: agentProviderSchema,
  ...tokenCountersShape,
});
export type ProviderTokenAnalytics = z.infer<typeof providerTokenAnalyticsSchema>;

export const modelTokenAnalyticsSchema = z.strictObject({
  provider: agentProviderSchema,
  model: z.string().trim().min(1).max(128),
  instanceId: providerInstanceIdSchema.optional(),
  ...tokenCountersShape,
  lastUsedAt: isoDateTime.optional(),
});
export type ModelTokenAnalytics = z.infer<typeof modelTokenAnalyticsSchema>;

export const desktopTokenAnalyticsSummarySchema = z.strictObject({
  totals: tokenUsageTotalsSchema,
  byProvider: z.array(providerTokenAnalyticsSchema),
  byModel: z.array(modelTokenAnalyticsSchema),
  updatedAt: isoDateTime,
  /**
   * Set when the totals cover only agent use in ZeroCanvas, over this many days. App versions
   * before P11-23 leave it out: they counted every Claude Code and Codex session on the computer.
   */
  periodDays: z.number().int().min(1).optional(),
});
export type DesktopTokenAnalyticsSummary = z.infer<typeof desktopTokenAnalyticsSummarySchema>;

export const desktopUsageResponseSchema = z.strictObject({
  snapshots: z.array(providerUsageSnapshotSchema),
  analytics: desktopTokenAnalyticsSummarySchema,
  fetchedAt: isoDateTime,
});
export type DesktopUsageResponse = z.infer<typeof desktopUsageResponseSchema>;

export const desktopUsageRefreshRequestSchema = z.strictObject({
  provider: agentProviderSchema.optional(),
  instanceId: providerInstanceIdSchema.optional(),
  force: z.boolean().optional(),
});
export type DesktopUsageRefreshRequest = z.infer<typeof desktopUsageRefreshRequestSchema>;
