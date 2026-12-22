import { getCloudflareContext } from "@opennextjs/cloudflare";
import { checkStatus } from "@/lib/server/status";

export const dynamic = "force-dynamic";

/** Public, for uptime monitors: 200 when nothing is down, 503 otherwise. */
export async function GET(): Promise<Response> {
  const { env } = await getCloudflareContext({ async: true });
  const report = await checkStatus(env as unknown as Parameters<typeof checkStatus>[0]);
  return Response.json(report, {
    status: report.ok ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
