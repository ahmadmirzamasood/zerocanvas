import type { UsageStatus } from "@zerocanvas/protocol";
import Link from "next/link";

// UTC: counters reset at midnight UTC, and server and browser must render the same text.
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

/**
 * The in-app warning at 80% and 100% (BILLING §3). Projects are left out: being at the project
 * limit is normal on Free and the dashboard already says so.
 */
export function UsageWarning({ usage }: { usage: UsageStatus }) {
  const hot = usage.meters.filter((m) => m.id !== "projects" && m.level !== "ok");
  if (hot.length === 0) return null;
  const full = hot.filter((m) => m.level === "full");
  const resets = dateFormat.format(new Date(usage.resetsAt));
  const names = (ms: typeof hot) => ms.map((m) => m.label.toLowerCase()).join(" and ");
  const message =
    full.length > 0
      ? `You've used all of your ${names(full)}.${full.some((m) => m.weekly) ? ` Weekly counters reset on ${resets}.` : ""}`
      : `You've used over 80% of your ${names(hot)}.`;
  return (
    <div
      role="status"
      data-testid="usage-warning"
      data-level={full.length > 0 ? "full" : "warn"}
      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
        full.length > 0
          ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-100"
          : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-100"
      }`}
    >
      <span>{message}</span>
      <Link href="/settings/usage" className="font-medium underline underline-offset-4">
        See usage
      </Link>
    </div>
  );
}
