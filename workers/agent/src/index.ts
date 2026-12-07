import { redactLogs } from "@zerocanvas/protocol";
import { exportGate } from "./export-limit.ts";
import { AgentTools } from "./tools-entry.ts";

redactLogs();

const workerName = "zerocanvas-agent" as const;

export { AgentTools };

/** Secrets this worker reads (Workers secrets when deployed, `.dev.vars` locally). */
export type WorkerSecrets = { ROOM_TOKEN_SECRET: string };

/**
 * The tools worker: `AgentTools` runs MCP tool calls over RPC, and HTTP serves image and code
 * exports. ZeroCanvas has no built-in agent of its own; external agents connect through MCP.
 */
export default {
  async fetch(request: Request, env: Env & WorkerSecrets): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health")
      return Response.json({ worker: workerName, ok: true });
    if (
      url.pathname === "/dev/screenshot" &&
      env.ZEROCANVAS_ENV === "local" &&
      request.method === "POST"
    ) {
      // Local only (tests): photograph posted HTML with the screenshot tool's Browser Rendering path.
      const { html, width, nodeId } = (await request.json()) as {
        html: string;
        width: number;
        nodeId?: string;
      };
      const { browserShooter } = await import("./browser.ts");
      const png = await browserShooter(env.BROWSER)(html, { width, nodeId });
      return new Response(png, { headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/exports/image" && request.method === "POST")
      return (await import("./export.ts")).exportImage(request, env, exportGate(env));
    if (url.pathname === "/exports/code" && request.method === "POST")
      return (await import("./export-code.ts")).exportCode(request, env, exportGate(env));
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env & WorkerSecrets>;
