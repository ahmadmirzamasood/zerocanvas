"use client";

/**
 * Desktop-only local provider quota meters and transcript token/cost analytics for Settings → Usage
 * (P11-6, `docs/engineering/DESKTOP_AGENTS.md §6.1`).
 *
 * Returns `null` in hosted web mode (when `window.zerocanvasDesktop` is absent) so web Settings →
 * Usage renders only ZeroCanvas's own meters.
 */
import {
  type DesktopBridgeInfo,
  type DesktopUsageResponse,
  desktopUsageResponseSchema,
  PROVIDER_DISPLAY_NAMES,
  type ProviderUsageSnapshot,
} from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { useCallback, useEffect, useState } from "react";

type DesktopPreloadWindow = Window & {
  zerocanvasDesktop?: {
    version: number;
    getRuntimeConfig: () => Promise<DesktopBridgeInfo>;
  };
};

const numberFormat = new Intl.NumberFormat("en");
const currencyFormat = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
});
const dateTimeFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function barColor(usedPercent: number): string {
  if (usedPercent >= 95) return "bg-red-500";
  if (usedPercent >= 80) return "bg-amber-500";
  return "bg-foreground/70";
}

function formatReset(resetAt: string | null): string {
  if (!resetAt) return "No reset time reported.";
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return "No reset time reported.";
  return `Resets ${dateTimeFormat.format(new Date(ms))} UTC.`;
}

function ProviderQuotaCard({ snapshot }: { snapshot: ProviderUsageSnapshot }) {
  const providerName = PROVIDER_DISPLAY_NAMES[snapshot.provider];
  const heading = snapshot.instanceId ? `${providerName} (${snapshot.instanceId})` : providerName;
  const keySlug = snapshot.instanceId
    ? `${snapshot.provider}-${snapshot.instanceId}`
    : snapshot.provider;

  return (
    <li className="grid gap-3 px-5 py-4" data-testid={`desktop-quota-${keySlug}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">{heading}</span>
        <span className="text-xs text-muted-foreground">
          {snapshot.status === "ok"
            ? snapshot.extraCreditsRemaining !== undefined
              ? `Extra credits: ${currencyFormat.format(snapshot.extraCreditsRemaining)}`
              : "Connected"
            : snapshot.status === "needs-auth"
              ? "Sign in required"
              : snapshot.status === "unavailable"
                ? "Not installed"
                : "Unavailable"}
        </span>
      </div>

      {snapshot.status === "ok" && snapshot.windows.length > 0 ? (
        <div className="grid gap-2.5">
          {snapshot.windows.map((win) => {
            const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
            return (
              <div key={win.id} className="grid gap-1">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="text-foreground">{win.label}</span>
                  <span className="tabular-nums text-muted-foreground">{pct}% used</span>
                </div>
                <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${barColor(win.usedPercent)}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">{formatReset(win.resetAt)}</p>
              </div>
            );
          })}
        </div>
      ) : snapshot.detail ? (
        <p className="text-xs text-muted-foreground">{snapshot.detail}</p>
      ) : null}
    </li>
  );
}

export function DesktopUsageSection() {
  const [bridge, setBridge] = useState<DesktopBridgeInfo | null>(null);
  const [data, setData] = useState<DesktopUsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const preload = (window as DesktopPreloadWindow).zerocanvasDesktop;
    if (!preload) return;
    let cancelled = false;
    void preload
      .getRuntimeConfig()
      .then((info) => {
        if (!cancelled) setBridge(info);
      })
      .catch(() => {
        if (!cancelled) setBridge(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadUsage = useCallback(
    async (force: boolean) => {
      if (!bridge) return;
      setLoading(true);
      setError(null);
      try {
        const endpoint = force ? `${bridge.httpUrl}/usage/refresh` : `${bridge.httpUrl}/usage`;
        const res = await fetch(endpoint, {
          method: force ? "POST" : "GET",
          headers: {
            authorization: `Bearer ${bridge.token}`,
            ...(force ? { "content-type": "application/json" } : {}),
          },
          ...(force ? { body: JSON.stringify({ force: true }) } : {}),
        });
        if (!res.ok) {
          setError("Could not read local provider usage from ZeroCanvas Desktop.");
          return;
        }
        const parsed = desktopUsageResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          setError("Received an unexpected local usage response.");
          return;
        }
        setData(parsed.data);
      } catch {
        setError("Could not reach the local ZeroCanvas Desktop runtime.");
      } finally {
        setLoading(false);
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!bridge) return;
    void loadUsage(false);
  }, [bridge, loadUsage]);

  if (!bridge) return null;

  return (
    <DesktopUsageContent
      data={data}
      loading={loading}
      error={error}
      onRefresh={() => void loadUsage(true)}
    />
  );
}

export function DesktopUsageContent({
  data,
  loading = false,
  error = null,
  onRefresh,
}: {
  data: DesktopUsageResponse | null;
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
}) {
  const visibleSnapshots = data?.snapshots.filter((s) => s.status !== "unavailable") ?? [];
  const withoutLimits = data?.snapshots.filter((s) => s.status === "unavailable" && s.detail) ?? [];
  const analytics = data?.analytics;

  return (
    <section
      aria-labelledby="desktop-usage-heading"
      className="grid gap-4"
      data-testid="desktop-usage-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="grid gap-0.5">
          <h2 id="desktop-usage-heading" className="text-lg font-semibold tracking-tight">
            Local agent usage
          </h2>
          <p className="text-xs text-muted-foreground">
            Your agents' plan limits and what they used in ZeroCanvas, read on this computer.
            Nothing is uploaded to ZeroCanvas Cloud.
          </p>
        </div>
        {onRefresh ? (
          <Button type="button" size="sm" variant="outline" disabled={loading} onClick={onRefresh}>
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
        ) : null}
      </div>

      {error ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {visibleSnapshots.length > 0 ? (
        <ul className="divide-y rounded-xl border" data-testid="desktop-provider-quotas">
          {visibleSnapshots.map((snapshot) => (
            <ProviderQuotaCard
              key={`${snapshot.provider}:${snapshot.instanceId ?? "default"}`}
              snapshot={snapshot}
            />
          ))}
        </ul>
      ) : null}

      {withoutLimits.length > 0 ? (
        <div className="grid gap-1 rounded-xl border px-5 py-4 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">Plan limits not available</p>
          {withoutLimits.map((s) => (
            <p key={`${s.provider}:${s.instanceId ?? "default"}`}>
              {`${PROVIDER_DISPLAY_NAMES[s.provider]}: ${s.detail}`}
            </p>
          ))}
        </div>
      ) : null}

      {analytics && !analytics.periodDays ? (
        <p className="rounded-xl border px-5 py-4 text-xs text-muted-foreground">
          Install the latest ZeroCanvas app to see what your agents used in ZeroCanvas. This version
          counts everything they did on this computer.
        </p>
      ) : null}

      {analytics?.periodDays ? (
        <div className="grid gap-3 rounded-xl border p-5" data-testid="desktop-token-analytics">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">
              {`Agent use in ZeroCanvas, last ${analytics.periodDays} days`}
            </h3>
            <span className="tabular-nums text-xs text-muted-foreground">
              {numberFormat.format(analytics.totals.totalTokens)} tokens ·{" "}
              {numberFormat.format(analytics.totals.turnCount)} responses ·{" "}
              {currencyFormat.format(analytics.totals.estimatedCostUsd)} est.
            </span>
          </div>

          <p className="text-xs text-muted-foreground">
            This is an estimate, not a bill. It shows what the same tokens would cost at public API
            prices; a Claude or ChatGPT subscription already covers them. Only Claude Code and Codex
            report their tokens.
          </p>

          {analytics.byModel.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b text-muted-foreground">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Provider / Model</th>
                    <th className="py-1.5 px-2 text-right font-medium">Input</th>
                    <th className="py-1.5 px-2 text-right font-medium">Output</th>
                    <th className="py-1.5 px-2 text-right font-medium">Cached</th>
                    <th className="py-1.5 pl-2 text-right font-medium">Est. cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {analytics.byModel.map((row) => (
                    <tr
                      key={`${row.provider}:${row.instanceId ?? ""}:${row.model}`}
                      data-testid={`analytics-row-${row.provider}-${row.model}`}
                    >
                      <td className="py-2 pr-3">
                        <span className="font-medium">
                          {PROVIDER_DISPLAY_NAMES[row.provider]}
                          {row.instanceId ? ` (${row.instanceId})` : ""}
                        </span>{" "}
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {row.model}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums">
                        {numberFormat.format(row.inputTokens)}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums">
                        {numberFormat.format(row.outputTokens)}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums">
                        {numberFormat.format(row.cacheReadTokens + row.cacheWriteTokens)}
                      </td>
                      <td className="py-2 pl-2 text-right tabular-nums">
                        {currencyFormat.format(row.estimatedCostUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Claude Code and Codex have not been used in ZeroCanvas in this period.
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
