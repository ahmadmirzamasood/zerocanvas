import { redactLogs, roomTokenFromProtocols, verifyRoomToken } from "@zerocanvas/protocol";
import { exportGate } from "./export-limit.ts";
import { type AgentSecrets, AgentSession, CLAIMS_HEADER } from "./session.ts";
import { AgentTools } from "./tools-entry.ts";

redactLogs();

const workerName = "zerocanvas-agent" as const;

export { AgentSession, AgentTools };

/**
 * Routes `GET /sessions/<projectId>` WebSocket upgrades to the AgentSession of that project and
 * user, after verifying the user's room token (the same one ProjectRoom accepts).
 */
export default {
  async fetch(request: Request, env: Env & AgentSecrets): Promise<Response> {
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
    const match = /^\/sessions\/([A-Za-z0-9-]{1,64})$/.exec(url.pathname);
    if (!match) return new Response("Not found", { status: 404 });
    if (request.method !== "GET" || request.headers.get("Upgrade") !== "websocket")
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    const token = roomTokenFromProtocols(request.headers.get("Sec-WebSocket-Protocol"));
    if (!token) return new Response("Missing token", { status: 401 });
    const verified = await verifyRoomToken(token, env.ROOM_TOKEN_SECRET);
    if (!verified.ok) return new Response(`Token ${verified.reason}`, { status: 401 });
    if (verified.claims.pid !== match[1])
      return new Response("This token is for another project", { status: 403 });
    const headers = new Headers(request.headers);
    headers.set(CLAIMS_HEADER, JSON.stringify(verified.claims));
    const name = `${verified.claims.pid}:${verified.claims.sub}`;
    return env.AGENT_SESSION.getByName(name).fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env & AgentSecrets>;
