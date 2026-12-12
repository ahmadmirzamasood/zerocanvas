import type { UsageMeter, UsageStatus } from "@zerocanvas/protocol";
import Link from "next/link";
import { DesktopUsageSection } from "./desktop-usage-section";

// UTC: counters reset at midnight UTC, and server and browser must render the same text.
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const number = new Intl.NumberFormat("en");

export function formatAmount(n: number, unit: UsageMeter["unit"]): string {
  if (unit === "count") return number.format(n);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

const BAR: Record<UsageMeter["level"], string> = {
  ok: "bg-foreground/70",
  warn: "bg-amber-500",
  full: "bg-red-500",
};

function Meter({ m, resetsAt }: { m: UsageMeter; resetsAt: string }) {
  const pct = m.limit ? Math.min(100, (m.used / m.limit) * 100) : 0;
  const resets = dateFormat.format(new Date(resetsAt));
  return (
    <li className="grid gap-2 px-5 py-4" data-testid={`meter-${m.id}`} data-level={m.level}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">{m.label}</span>
        <span className="tabular-nums text-muted-foreground">
          {formatAmount(m.used, m.unit)}
          {m.limit !== null ? ` of ${formatAmount(m.limit, m.unit)}` : " · unlimited"}
        </span>
      </div>
      {m.limit !== null ? (
        // The numbers above say the same, so the bar stays out of the accessibility tree.
        <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className={`h-full rounded-full ${BAR[m.level]}`} style={{ width: `${pct}%` }} />
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {m.level === "full"
          ? m.weekly
            ? `Used up. It resets on ${resets}.`
            : "At the limit. Delete something or upgrade to add more."
          : m.level === "warn"
            ? `Over 80% used${m.weekly ? `; resets on ${resets}` : ""}.`
            : m.weekly
              ? `Resets on ${resets}.`
              : "Doesn't reset."}
      </p>
    </li>
  );
}

export function UsagePanel({ initial: status }: { initial: UsageStatus }) {
  return (
    <section aria-labelledby="usage-heading" className="grid gap-6">
      <div className="grid gap-1">
        <h1 id="usage-heading" className="text-2xl font-semibold tracking-tight">
          Usage
        </h1>
        <p className="text-sm text-muted-foreground">
          {status.planName} plan. Weekly counters reset every Monday at 00:00 UTC, next on{" "}
          {dateFormat.format(new Date(status.resetsAt))}. When one runs out, that feature stops
          until then; nothing else is affected.
        </p>
      </div>

      <ul className="divide-y rounded-xl border">
        {status.meters.map((m) => (
          <Meter key={m.id} m={m} resetsAt={status.resetsAt} />
        ))}
      </ul>

      <DesktopUsageSection />

      <p className="text-sm text-muted-foreground">
        ZeroCanvas doesn't run a model of its own. Your agent (Claude Code, Grok Build and Codex)
        connects over MCP, and its model usage is billed by its own provider. See or disconnect
        connected agents in{" "}
        <Link className="underline underline-offset-4" href="/settings/connections">
          Connections
        </Link>
        .{" "}
        {status.plan === "free" ? (
          <Link className="underline underline-offset-4" href="/settings/billing">
            See plans
          </Link>
        ) : null}
      </p>
    </section>
  );
}
