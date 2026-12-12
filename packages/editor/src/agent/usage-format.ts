/**
 * Pure formatting and severity helpers for desktop provider usage snapshots and rate-limit
 * recovery countdowns (P11-2, `docs/engineering/DESKTOP_AGENTS.md §6`).
 */
import {
  type AgentProvider,
  PROVIDER_DISPLAY_NAMES,
  type ProviderUsageSnapshot,
} from "@zerocanvas/protocol";

export type UsageSeverity = "ok" | "warn" | "full";

export function usageSeverity(usedPercent: number): UsageSeverity {
  if (usedPercent >= 95) return "full";
  if (usedPercent >= 80) return "warn";
  return "ok";
}

export function formatResetCountdown(resetAt: string | null, nowMs: number): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return null;
  const remainingSec = Math.ceil((targetMs - nowMs) / 1000);
  if (remainingSec <= 0) return "now";

  if (remainingSec < 60) {
    return `${remainingSec}s`;
  }
  const totalMin = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (totalMin < 60) {
    return secs > 0 ? `${totalMin}m ${secs}s` : `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (totalHours < 24) {
    return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export type UsageCapsuleItem =
  | {
      kind: "window";
      key: string;
      provider: AgentProvider;
      providerLabel: string;
      windowLabel: string;
      usedPercent: number;
      severity: UsageSeverity;
      resetLabel: string | null;
    }
  | {
      kind: "status";
      key: string;
      provider: AgentProvider;
      providerLabel: string;
      status: "needs-auth" | "error";
      detail: string;
    };

export function buildUsageCapsules(
  snapshots: readonly ProviderUsageSnapshot[],
  nowMs: number,
): UsageCapsuleItem[] {
  const counts = new Map<AgentProvider, number>();
  for (const snapshot of snapshots) {
    if (snapshot.status === "unavailable") continue;
    counts.set(snapshot.provider, (counts.get(snapshot.provider) ?? 0) + 1);
  }

  const items: UsageCapsuleItem[] = [];
  for (const snapshot of snapshots) {
    const baseLabel = PROVIDER_DISPLAY_NAMES[snapshot.provider];
    const multiAccount = (counts.get(snapshot.provider) ?? 0) > 1;
    const providerLabel =
      multiAccount && snapshot.instanceId ? `${baseLabel} (${snapshot.instanceId})` : baseLabel;
    const instanceSuffix = snapshot.instanceId ? `:${snapshot.instanceId}` : "";
    if (snapshot.status === "ok") {
      for (const win of snapshot.windows) {
        const rounded = Math.round(win.usedPercent);
        items.push({
          kind: "window",
          key: `${snapshot.provider}${instanceSuffix}:${win.id}`,
          provider: snapshot.provider,
          providerLabel,
          windowLabel: win.label,
          usedPercent: rounded,
          severity: usageSeverity(win.usedPercent),
          resetLabel: formatResetCountdown(win.resetAt, nowMs),
        });
      }
      continue;
    }
    if (snapshot.status === "needs-auth" || snapshot.status === "error") {
      items.push({
        kind: "status",
        key: `${snapshot.provider}${instanceSuffix}:${snapshot.status}`,
        provider: snapshot.provider,
        providerLabel,
        status: snapshot.status,
        detail:
          snapshot.detail ??
          (snapshot.status === "needs-auth" ? "Sign in required" : "Usage unavailable"),
      });
    }
  }
  return items;
}
