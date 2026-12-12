/**
 * Desktop local-agent detection, live provider usage snapshots, and automatic rate-limit
 * recovery contracts (P11-1, `docs/engineering/DESKTOP_AGENTS.md §3, §6`).
 */
import { z } from "zod";
import { agentProviderSchema } from "./agent-models.ts";

const nonEmpty = z.string().trim().min(1).max(256);
const isoDateTime = z.iso.datetime({ offset: true });

export const providerDetectionStatusSchema = z.strictObject({
  provider: agentProviderSchema,
  installed: z.boolean(),
  authenticated: z.boolean(),
  version: z.string().trim().min(1).max(64).optional(),
  binaryPath: z.string().trim().min(1).max(512).optional(),
  accountLabel: z.string().trim().min(1).max(200).optional(),
  error: z.string().trim().min(1).max(500).optional(),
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
  policyEpoch: z.number().int().min(0),
  goalStartedAt: isoDateTime.nullable().optional(),
  goalPausedAt: isoDateTime.nullable().optional(),
});
export type UsageLimitRecovery = z.infer<typeof usageLimitRecoverySchema>;

export const usageLimitRecoverySourceSchema = z.strictObject({
  admissionSequence: z.number().int().min(0).optional(),
  turnId: nonEmpty,
  bindingKey: nonEmpty,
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
