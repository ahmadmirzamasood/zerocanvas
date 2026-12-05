/**
 * ZIP code export (PRD F23, P9-8, Pro): the generated project with its images. Only the web app
 * calls this, after a click in the editor, with the user's room token; agents and MCP have no
 * tool for it. Loaded lazily (it needs the compiler).
 */
import { PLANS } from "@zerocanvas/billing";
import { compile, loadWorkerCompiler } from "@zerocanvas/compiler-wasm/worker";
import type { ProjectDocument } from "@zerocanvas/model";
import { type RoomClaims, verifyRoomToken } from "@zerocanvas/protocol";
import type { ExportGate } from "./export-limit.ts";
import type { AgentSecrets } from "./session.ts";
import { zip } from "./zip.ts";

const fail = (status: number, code: string) => Response.json({ code }, { status });

export async function exportCode(
  request: Request,
  env: Env & AgentSecrets,
  allowed: ExportGate,
): Promise<Response> {
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const verified = token ? await verifyRoomToken(token, env.ROOM_TOKEN_SECRET) : null;
  if (!verified?.ok) return fail(401, "UNAUTHENTICATED");
  const { claims } = verified;
  if (!PLANS[claims.plan].features.codeExport) return fail(403, "PLAN_REQUIRED");
  if (!(await allowed(claims.ws, "code_exports"))) return fail(429, "RATE_LIMITED");

  const room = env.PROJECT_ROOM.getByName(claims.pid) as unknown as {
    agentDocument(claims: RoomClaims): Promise<ProjectDocument>;
  };
  loadWorkerCompiler();
  const { files, assets } = compile(await room.agentDocument(claims));
  // Workspace prefix added here, as everywhere: a document can't name another tenant's keys.
  const key = (asset: { key: string }) => `ws/${claims.ws}/${asset.key}`;
  const stored = await Promise.all(assets.map((a) => env.FILES.head(key(a))));
  if (stored.includes(null)) return fail(422, "ASSET_MISSING");
  return new Response(
    zip([
      ...Object.entries(files).map(([path, text]) => ({
        path,
        bytes: async () => new TextEncoder().encode(text),
      })),
      ...assets.map((a) => ({
        path: a.path,
        async bytes() {
          const file = await env.FILES.get(key(a));
          if (!file) throw new Error("An asset went missing during the export");
          return new Uint8Array(await file.arrayBuffer());
        },
      })),
    ]),
    { headers: { "content-type": "application/zip" } },
  );
}
