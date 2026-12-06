/** The build sandbox worker (P9-1). Only the jobs worker reaches it, through `BUILD_SANDBOX`. */
import { WorkerEntrypoint } from "cloudflare:workers";
import { mayFetch, outboundHeaders, withRetry } from "./egress.ts";

export { BuildSandbox } from "./sandbox.ts";

const workerName = "zerocanvas-builder" as const;

/** Every HTTPS request a build makes to an allowlisted host passes here. */
export class BuildEgress extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (!mayFetch(request.method, request.url))
      return new Response("Blocked by the build sandbox", { status: 403 });
    // Redirects go back to the build, so a redirect to another host is refused there.
    const started = Date.now();
    let tries = 0;
    const res = await withRetry(async () => {
      tries++;
      const t = Date.now();
      try {
        const r = await fetch(request.url, {
          method: request.method,
          headers: outboundHeaders(request.headers),
          redirect: "manual",
        });
        console.log(`[egress-diag] try ${tries} ${r.status} ${Date.now() - t}ms ${request.url}`);
        return r;
      } catch (e) {
        console.log(
          `[egress-diag] try ${tries} THREW ${Date.now() - t}ms ${request.url} ${e instanceof Error ? e.message : e}`,
        );
        throw e;
      }
    });
    console.log(
      `[egress-diag] done ${res.status} tries=${tries} ${Date.now() - started}ms ua=${request.headers.get("user-agent")} ${request.url}`,
    );
    // `fetch` already decompressed the body, and Turbopack's font download can't.
    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(res.body, { status: res.status, headers });
  }
}

export default {
  async fetch(): Promise<Response> {
    return Response.json({ worker: workerName, ok: true });
  },
} satisfies ExportedHandler<Env>;
