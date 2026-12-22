/**
 * Public status (P10-7): is each part of ZeroCanvas answering? Only up/down and timings leave
 * the server, never error text. An outside uptime monitor watches /api/status as well
 * (docs/runbooks/backups-and-monitoring.md), since this page can't report its own outage.
 */
export type ComponentStatus = "up" | "down" | "not configured";

export type StatusComponent = { id: string; name: string; status: ComponentStatus; ms?: number };

export type StatusReport = {
  ok: boolean;
  checkedAt: string;
  components: StatusComponent[];
};

export const PROBE_TIMEOUT_MS = 2000;

type StatusEnv = {
  DB?: { prepare(sql: string): { first(): Promise<unknown> } };
  CONFIG?: { get(key: string): Promise<unknown> };
  FILES?: { head(key: string): Promise<unknown> };
  ZEROCANVAS_REALTIME_URL?: string;
  ZEROCANVAS_AGENT_URL?: string;
  ZEROCANVAS_MCP_URL?: string;
  ZEROCANVAS_USERCONTENT_URL?: string;
};

async function timed(
  id: string,
  name: string,
  run: (() => Promise<unknown>) | null,
): Promise<StatusComponent> {
  if (!run) return { id, name, status: "not configured" };
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), PROBE_TIMEOUT_MS);
      }),
    ]);
    return { id, name, status: "up", ms: Date.now() - start };
  } catch {
    return { id, name, status: "down", ms: Date.now() - start };
  } finally {
    clearTimeout(timer);
  }
}

/** `ws://host:8787/path` → `http://host:8787/health`. */
export function healthUrl(base: string): string {
  const url = new URL(base.replace(/^ws(s?):/, "http$1:"));
  url.pathname = "/health";
  url.search = "";
  return url.toString();
}

function workerProbe(base: string | undefined, fetcher: typeof fetch) {
  if (!base) return null;
  return async () => {
    const res = await fetcher(healthUrl(base), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) throw new Error(String(res.status));
  };
}

export async function checkStatus(
  env: StatusEnv,
  fetcher: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<StatusReport> {
  const { DB, CONFIG, FILES } = env;
  const components = await Promise.all([
    timed("database", "Database", DB ? () => DB.prepare("select 1").first() : null),
    timed("config", "Configuration store", CONFIG ? () => CONFIG.get("health:probe") : null),
    timed("files", "File storage", FILES ? () => FILES.head("health/probe") : null),
    timed("realtime", "Live editing", workerProbe(env.ZEROCANVAS_REALTIME_URL, fetcher)),
    timed("agent", "Agent", workerProbe(env.ZEROCANVAS_AGENT_URL, fetcher)),
    timed("mcp", "MCP server", workerProbe(env.ZEROCANVAS_MCP_URL, fetcher)),
    timed("sites", "Previews and sites", workerProbe(env.ZEROCANVAS_USERCONTENT_URL, fetcher)),
  ]);
  return {
    ok: components.every((c) => c.status !== "down"),
    checkedAt: now.toISOString(),
    components,
  };
}
