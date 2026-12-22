import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Metadata } from "next";
import { type ComponentStatus, checkStatus } from "@/lib/server/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Status · ZeroCanvas" };

const LABEL: Record<ComponentStatus, string> = {
  up: "Working",
  down: "Not responding",
  "not configured": "Not set up here",
};

const DOT: Record<ComponentStatus, string> = {
  up: "bg-emerald-500",
  down: "bg-red-500",
  "not configured": "bg-muted-foreground/40",
};

export default async function StatusPage() {
  const { env } = await getCloudflareContext({ async: true });
  const report = await checkStatus(env as unknown as Parameters<typeof checkStatus>[0]);
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-6 px-6 py-16">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-muted-foreground">ZeroCanvas</p>
        <h1 className="text-3xl font-semibold tracking-tight" data-testid="status-summary">
          {report.ok ? "All systems working" : "Some parts are not responding"}
        </h1>
        <p className="text-sm text-muted-foreground">
          Checked {new Date(report.checkedAt).toUTCString()}. Reload to check again.
        </p>
      </div>
      <ul className="divide-y rounded-lg border">
        {report.components.map((c) => (
          <li
            key={c.id}
            className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
            data-testid={`status-${c.id}`}
          >
            <span className="font-medium">{c.name}</span>
            <span className="flex items-center gap-2 text-muted-foreground">
              <span aria-hidden className={`size-2 rounded-full ${DOT[c.status]}`} />
              {LABEL[c.status]}
              {c.ms !== undefined && c.status === "up" ? (
                <span className="tabular-nums">· {c.ms} ms</span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </main>
  );
}
