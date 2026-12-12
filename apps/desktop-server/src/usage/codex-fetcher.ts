/**
 * Non-throwing live usage fetcher for Codex (`codex`, P11-6).
 *
 * Isolates `CODEX_HOME` / OpenAI API-key credentials per `ProviderInstanceId` and computes a
 * non-secret `cacheKey` over active credentials so account switches invalidate cached snapshots
 * immediately before TTL expiry.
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

function parseCodexWindows(payload: Record<string, unknown>): ProviderUsageWindow[] {
  const out: ProviderUsageWindow[] = [];

  if (Array.isArray(payload.windows)) {
    for (const item of payload.windows) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
      const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : id;
      const usedPercent = clampPercent(obj.usedPercent ?? obj.used_percent);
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

  const rateLimits =
    payload.rate_limits && typeof payload.rate_limits === "object"
      ? (payload.rate_limits as Record<string, unknown>)
      : payload;

  const pairs: ReadonlyArray<[string, string, string]> = [
    ["primary", "5h", "5h"],
    ["secondary", "weekly", "Weekly"],
  ];
  for (const [key, id, label] of pairs) {
    const entry = rateLimits[key];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const usedPercent = clampPercent(obj.usedPercent ?? obj.used_percent);
    if (usedPercent !== null) {
      out.push({
        id,
        label,
        usedPercent,
        resetAt: toIsoResetAt(obj.resetAt ?? obj.reset_at ?? obj.resets_at),
      });
    }
  }

  return out;
}

function parseCodexCredits(payload: Record<string, unknown>): number | undefined {
  if (
    typeof payload.extraCreditsRemaining === "number" &&
    Number.isFinite(payload.extraCreditsRemaining) &&
    payload.extraCreditsRemaining >= 0
  ) {
    return payload.extraCreditsRemaining;
  }
  if (payload.credits && typeof payload.credits === "object") {
    const credits = payload.credits as Record<string, unknown>;
    const balance = credits.balance ?? credits.remaining;
    if (typeof balance === "number" && Number.isFinite(balance) && balance >= 0) {
      return balance;
    }
  }
  return undefined;
}

export function resolveCodexHome(ctx: ProviderUsageFetchContext): string | undefined {
  if (ctx.configDir?.trim()) return ctx.configDir.trim();
  if (ctx.env.CODEX_HOME?.trim()) return ctx.env.CODEX_HOME.trim();
  if (ctx.isolateCredentials) return undefined;
  return join(homedir(), ".codex");
}

export class CodexUsageFetcher implements ProviderUsageFetcher {
  readonly provider = "codex" as const;

  cacheKey(ctx: ProviderUsageFetchContext): string {
    const codexHome = resolveCodexHome(ctx);
    const credentialFiles = codexHome ? [join(codexHome, "auth.json")] : [];
    return fingerprintCredentialSource(
      [
        this.provider,
        ctx.instanceId ?? "default",
        ctx.isolateCredentials ? "isolated" : "ambient",
        codexHome,
        ctx.env.OPENAI_API_KEY,
        ctx.env.CODEX_API_KEY,
        ctx.env.OPENAI_ORG_ID,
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
      const resolved = resolveBinary(PROVIDER_BINARY_NAMES.codex, {
        customBinaryPath: ctx.binaryPath,
        env: ctx.env,
      });
      if (!resolved.ok) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "unavailable",
          detail: sanitizeUsageDetail(resolved.error) ?? "Codex CLI not found.",
          windows: [],
        });
      }

      const codexHome = resolveCodexHome(ctx);
      const execEnv: NodeJS.ProcessEnv = {
        ...ctx.env,
        ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      };

      const result = await execCommand(resolved.path, ["usage", "--json"], {
        env: execEnv,
        timeoutMs: ctx.timeoutMs ?? 5_000,
      });

      if (result.timedOut) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "error",
          detail: "Codex usage check timed out.",
          windows: [],
        });
      }
      if (result.spawnError) {
        return providerUsageSnapshotSchema.parse({
          ...base,
          status: "error",
          detail: sanitizeUsageDetail(result.spawnError) ?? "Could not run Codex usage probe.",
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
                "Sign in with `codex login` to view usage.",
              windows: [],
            });
          }
          if (payload.status === "error") {
            return providerUsageSnapshotSchema.parse({
              ...base,
              status: "error",
              detail:
                sanitizeUsageDetail(payload.detail ?? payload.error ?? payload.message) ??
                "Codex usage check failed.",
              windows: [],
            });
          }

          const windows = parseCodexWindows(payload);
          const extraCreditsRemaining = parseCodexCredits(payload);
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
            detail: "Codex usage probe returned invalid JSON.",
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
          detail: "Sign in with `codex login` to view usage.",
          windows: [],
        });
      }

      return providerUsageSnapshotSchema.parse({
        ...base,
        status: "error",
        detail:
          sanitizeUsageDetail(result.stderr || result.stdout) ??
          "Codex CLI did not return structured usage data.",
        windows: [],
      });
    } catch (err) {
      return {
        ...base,
        status: "error",
        detail:
          sanitizeUsageDetail(err instanceof Error ? err.message : undefined) ??
          "Unexpected error checking Codex usage.",
        windows: [],
      };
    }
  }
}
