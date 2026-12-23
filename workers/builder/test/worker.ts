import type { BuildOptions } from "@zerocanvas/protocol";
import { BuildEgress as Egress, BuildSandbox as Sandbox } from "../src/index.ts";

export { FontCache } from "../src/index.ts";

const GOOGLE = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

/** With `offline` set, Google Fonts can't be reached, as on a day Google is down (P9-1a). */
export class BuildEgress extends Egress {
  protected override upstream(url: string, init: RequestInit): Promise<Response> {
    const { offline } = this.ctx.props as { offline?: boolean };
    if (offline && GOOGLE.has(new URL(url).hostname))
      return Promise.reject(new Error("Google Fonts is unreachable in this test"));
    return super.upstream(url, init);
  }
}

export class BuildSandbox extends Sandbox {
  private offline = false;

  async buildOffline(...args: Parameters<Sandbox["build"]>): ReturnType<Sandbox["build"]> {
    this.offline = true;
    try {
      return await this.build(...args);
    } finally {
      this.offline = false;
    }
  }

  protected override egress(): Fetcher {
    return this.ctx.exports.BuildEgress({ props: { offline: this.offline } });
  }
}

/** Enough short-lived objects to make V8 collect whatever nothing refers to any more. */
async function collectGarbage(): Promise<void> {
  for (let round = 0; round < 40; round++) {
    Array.from({ length: 20_000 }, (_, i) => ({ i, text: `${round}-${i}` }));
    await scheduler.wait(5);
  }
}

/**
 * POST a source tar; the answer is the built site, with the rest of the result in a header.
 * `x-google: unreachable` builds without Google Fonts. `x-read: late` collects garbage before
 * the site is read.
 */
export default {
  async fetch(request, env): Promise<Response> {
    const options = JSON.parse(request.headers.get("x-options") ?? "{}") as BuildOptions;
    const ns = env.BUILD_SANDBOX as unknown as DurableObjectNamespace<BuildSandbox>;
    const sandbox = ns.getByName(crypto.randomUUID());
    const source = request.body as ReadableStream<Uint8Array>;
    const result = await (request.headers.get("x-google") === "unreachable"
      ? sandbox.buildOffline(source, options)
      : sandbox.build(source, options));
    if (request.headers.get("x-read") === "late") await collectGarbage();
    const { ok, ms, log } = result;
    const info = {
      ok,
      ms,
      log: log.slice(-3000),
      ...(result.ok ? { counted: result.files } : { code: result.code }),
    };
    return new Response(result.ok ? result.site : null, {
      headers: { "x-result": encodeURIComponent(JSON.stringify(info)) },
    });
  },
} satisfies ExportedHandler<Env>;
