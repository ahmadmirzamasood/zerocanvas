"use client";

/**
 * Live provider quota capsules and rate-limit auto-recovery pause divider
 * (`docs/engineering/DESKTOP_AGENTS.md §6`).
 */
import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderUsageSnapshot,
  type UsageLimitRecovery,
} from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { AlertTriangleIcon, ClockIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { buildUsageCapsules, formatResetCountdown, type UsageSeverity } from "./usage-format.ts";

export type UsageLimitCapsulesProps = {
  snapshots: readonly ProviderUsageSnapshot[];
  /** Fixed clock for deterministic tests; defaults to live wall clock. */
  nowMs?: number;
};

const SEVERITY_CLASS: Record<UsageSeverity, string> = {
  ok: "border-border bg-muted/50 text-foreground",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200",
  full: "border-destructive/40 bg-destructive/10 text-destructive",
};

export function UsageLimitCapsules({ snapshots, nowMs }: UsageLimitCapsulesProps) {
  const [tick, setTick] = useState(() => nowMs ?? Date.now());
  const currentNow = nowMs ?? tick;

  useEffect(() => {
    if (nowMs !== undefined || snapshots.length === 0) return;
    const id = setInterval(() => setTick(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [nowMs, snapshots.length]);

  const items = buildUsageCapsules(snapshots, currentNow);
  if (items.length === 0) return null;

  return (
    <section
      className="flex flex-wrap gap-1.5"
      aria-label="Provider usage limits"
      data-testid="usage-limit-capsules"
    >
      {items.map((item) => {
        if (item.kind === "status") {
          return (
            <span
              key={item.key}
              title={item.detail}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-800 dark:text-amber-200"
            >
              <AlertTriangleIcon className="size-3 shrink-0" aria-hidden />
              <span>{item.providerLabel}:</span>
              <span>{item.status === "needs-auth" ? "Sign in" : "Error"}</span>
            </span>
          );
        }
        return (
          <span
            key={item.key}
            title={
              item.resetLabel
                ? `${item.providerLabel} ${item.windowLabel}: ${item.usedPercent}% used · resets in ${item.resetLabel}`
                : `${item.providerLabel} ${item.windowLabel}: ${item.usedPercent}% used`
            }
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${SEVERITY_CLASS[item.severity]}`}
          >
            <span className="font-medium">{item.providerLabel}</span>
            <span className="text-muted-foreground">{item.windowLabel}</span>
            <span className="tabular-nums font-medium">{item.usedPercent}%</span>
            {item.resetLabel ? (
              <span className="tabular-nums text-muted-foreground">· {item.resetLabel}</span>
            ) : null}
          </span>
        );
      })}
    </section>
  );
}

export type UsageLimitPauseDividerProps = {
  recovery: UsageLimitRecovery;
  onCancel?: (recoveryId: string) => void;
  /** Fixed clock for deterministic tests; defaults to live 1s countdown. */
  nowMs?: number;
};

export function UsageLimitPauseDivider({ recovery, onCancel, nowMs }: UsageLimitPauseDividerProps) {
  const [tick, setTick] = useState(() => nowMs ?? Date.now());
  const currentNow = nowMs ?? tick;

  useEffect(() => {
    if (nowMs !== undefined || recovery.state === "resuming") return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [nowMs, recovery.state]);

  const providerLabel = PROVIDER_DISPLAY_NAMES[recovery.provider];
  const countdown = formatResetCountdown(recovery.resetAt, currentNow);
  const resuming = recovery.state === "resuming";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="usage-limit-pause-divider"
      className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-900 dark:text-amber-100"
    >
      <div className="flex min-w-0 items-center gap-2">
        <ClockIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <span className="truncate">
          {resuming
            ? `Resuming ${providerLabel} turn…`
            : countdown === "now" || !countdown
              ? `${providerLabel} rate limit reached · Resuming now`
              : `${providerLabel} rate limit reached · Auto-resuming in ${countdown}`}
        </span>
      </div>
      {onCancel && !resuming ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 shrink-0 px-2 text-[11px]"
          onClick={() => onCancel(recovery.id)}
        >
          Cancel
        </Button>
      ) : null}
    </div>
  );
}
