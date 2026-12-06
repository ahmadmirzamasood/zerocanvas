import type { BuildOptions } from "@zerocanvas/protocol";

export { BuildEgress, BuildSandbox } from "../src/index.ts";

/** POST a source tar; the answer is the built site, with the rest of the result in a header. */
export default {
  async fetch(request, env): Promise<Response> {
    const options = JSON.parse(request.headers.get("x-options") ?? "{}") as BuildOptions;
    const sandbox = env.BUILD_SANDBOX.getByName(crypto.randomUUID());
    const result = await sandbox.build(request.body as ReadableStream<Uint8Array>, options);
    const { ok, ms, log } = result;
    const info = { ok, ms, log: log.slice(-3000), code: ok ? undefined : result.code };
    // DIAGNOSTIC: a failed build answers with its whole log.
    return new Response(result.ok ? result.site : log, {
      headers: { "x-result": encodeURIComponent(JSON.stringify(info)) },
    });
  },
} satisfies ExportedHandler<Env>;
