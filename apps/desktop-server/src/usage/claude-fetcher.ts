/**
 * Non-throwing live usage fetcher for Claude Code (`claudeAgent`, P11-6).
 *
 * Isolates `CLAUDE_CONFIG_DIR` / OAuth / API-key credentials per `ProviderInstanceId` and
 * computes a non-secret `cacheKey` over active credentials so account switches invalidate
 * cached quota snapshots immediately.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ProviderUsageSnapshot,
  type ProviderUsageWindow,
  providerUsageSnapshotSchema,
} from "@zerocanvas/protocol";
import { execCommand, PROVIDER_BINARY_NAMES, resolveBinary } from "../providers/probe.ts";
import { fingerprintCredentialSource, sanitizeUsageDetail } from "./credentials.ts";
import type { ProviderUsageFetchContext, ProviderUsageFetcher } from "./types.ts";

function toIsoResetAt(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

function clampPercent(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, raw));
}

function parseWindows(payload: Record<string, unknown>): ProviderUsageWindow[] {
  const out: ProviderUsageWindow[] = [];

  if (Array.isArray(payload.windows)) {
    for (const item of payload.windows) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
      const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : id;
      const usedPercent = clampPercent(obj.usedPercent ?? obj.used_percent ?? obj.utilization);
      if (id && label && usedPercent !== null) {
        out.push({
          id: id.slice(0, 256),
          label: label.slice(0, 256),
          usedPercent,
          resetAt: toIsoResetAt(obj.resetAt ?? obj.reset_at ?? obj.resets_at),
        });
      }
    }
    return out.slice(0, 16);
  }

  const namedWindows: ReadonlyArray<[string, string, string]> = [
    ["five_hour", "5h", "5h"],
    ["seven_day", "7d", "7d"],
    ["seven_day_sonnet", "7d-sonnet", "Sonnet 7d"],
    ["seven_day_opus", "7d-opus", "Opus 7d"],
  ];
  for (const [key, id, label] of namedWindows) {
    const entry = payload[key];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const usedPercent = clampPercent(obj.utilization ?? obj.usedPercent ?? obj.used_percent);
    if (usedPercent !== null) {
      out.push({
        id,
        label,
        usedPercent,
        resetAt: toIsoResetAt(obj.resets_at ?? obj.resetAt ?? obj.reset_at),
      });
    }
  }
  return out;
}

function parseExtraCredits(payload: Record<string, unknown>): number | undefined {
  if (
    typeof payload.extraCreditsRemaining === "number" &&
    Number.isFinite(payload.extraCreditsRemaining) &&
    payload.extraCreditsRemaining >= 0
  ) {
    return payload.extraCreditsRemaining;
  }
  if (payload.extra_usage && typeof payload.extra_usage === "object") {
    const extra = payload.extra_usage as Record<string, unknown>;
    const remaining = extra.remaining ?? extra.balance;
    if (typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0) {
      return remaining;
    }
  }
  return undefined;
}

export function resolveClaudeConfigDir(ctx: ProviderUsageFetchContext): string | undefined {
  if (ctx.configDir?.trim()) return ctx.configDir.trim();
  if (ctx.env.CLAUDE_CONFIG_DIR?.trim()) return ctx.env.CLAUDE_CONFIG_DIR.trim();
  if (ctx.isolateCredentials) return undefined;
  return join(homedir(), ".claude");
}

export class ClaudeUsageFetcher implements ProviderUsageFetcher {
  readonly provider = "claudeAgent" as const;

  cacheKey(ctx: ProviderUsageFetchContext): string {
    const configDir = resolveClaudeConfigDir(ctx);
    const credentialFiles = configDir
      ? [join(configDir, ".credentials.json"), join(configDir, "credentials.json")]
      : [];
    return fingerprintCredentialSource(
      [
        this.provider,
        ctx.instanceId ?? "default",
        ctx.isolateCredentials ? "isolated" : "ambient",
        configDir,
        ctx.env.CLAUDE_CODE_OAUTH_TOKEN,
        ctx.env.ANTHROPIC_API_KEY,
        ctx.env.ANTHROPIC_AUTH_TOKEN,
      ],
      credentialFiles,
    );
  }

  async fetch(ctx: ProviderUsageFetchContext): Promise<ProviderUsageSnapshot> {
    const fetchedAt = new Date().toISOString();
    const base = {
      provider: this.provider,
      ...(ctx.instanceId ? { instanceId: ctx.instanceId } : {}),
      fetchedAt,
    };

    try {
      const resolved = resolveBinary(PROVIDER_BINARY_NAMES.claudeAgent, {
        customBinaryPath: ctx.binaryPath,
        env: ctx.env,
      });
      if (!resolved.ok) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "unavailable",
          detail: sanitizeUsageDetail(resolved.error) ?? "Claude Code CLI not found.",
          windows: [],
        });
      }

      const configDir = resolveClaudeConfigDir(ctx);
      const execEnv: NodeJS.ProcessEnv = {
        ...ctx.env,
        ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
      };

      const result = await execCommand(resolved.path, ["usage", "--json"], {
        env: execEnv,
        timeoutMs: ctx.timeoutMs ?? 5_000,
      });

      if (result.timedOut) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "error",
          detail: "Usage check timed out.",
          windows: [],
        });
      }
      if (result.spawnError) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "error",
          detail: sanitizeUsageDetail(result.spawnError) ?? "Could not run Claude usage probe.",
          windows: [],
        });
      }

      const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
      const trimmed = result.stdout.trim();
      if (trimmed.startsWith("{")) {
        try {
          const payload = JSON.parse(trimmed) as Record<string, unknown>;
          if (payload.status === "needs-auth" || payload.authenticated === false) {
            return providerUsageSnapshotSchema.parse({
              ...base,
              status: "needs-auth",
              detail:
                sanitizeUsageDetail(payload.detail ?? payload.message) ??
                "Sign in with `claude auth login` to view usage.",
              windows: [],
            });
          }
          if (payload.status === "error") {
            return providerUsageSnapshotSchema.parse({
              ...base,
              status: "error",
              detail:
                sanitizeUsageDetail(payload.detail ?? payload.error ?? payload.message) ??
                "Claude usage check failed.",
              windows: [],
            });
          }

          const windows = parseWindows(payload);
          const extraCreditsRemaining = parseExtraCredits(payload);
          return providerUsageSnapshotSchema.parse({
            ...base,
            status: "ok",
            ...(sanitizeUsageDetail(payload.detail)
              ? { detail: sanitizeUsageDetail(payload.detail) }
              : {}),
            windows,
            ...(extraCreditsRemaining !== undefined ? { extraCreditsRemaining } : {}),
          });
        } catch {
          return providerUsageSnapshotSchema.parse({
            ...base,
            status: "error",
            detail: "Claude usage probe returned invalid JSON.",
            windows: [],
          });
        }
      }

      if (
        /\b(?:not logged in|unauthenticated|not authenticated|login required|sign in required|unauthorized)\b/.test(
          combined,
        )
      ) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "needs-auth",
          detail: "Sign in with `claude auth login` to view usage.",
          windows: [],
        });
      }

      // Released versions have no `usage` command (checked with 2.1.299), so this isn't a fault.
      if (/\bunknown (?:option|command)\b/.test(combined)) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "unavailable",
          detail: "This version of Claude Code doesn't report usage.",
          windows: [],
        });
      }

      return providerUsageSnapshotSchema.parse({
        ...base,
        status: "error",
        detail:
          sanitizeUsageDetail(result.stderr || result.stdout) ??
          "Claude CLI did not return structured usage data.",
        windows: [],
      });
    } catch (err) {
      return {
        ...base,
        status: "error",
        detail:
          sanitizeUsageDetail(err instanceof Error ? err.message : undefined) ??
          "Unexpected error checking Claude usage.",
        windows: [],
      };
    }
  }
}
