/**
 * Image export (PRD F22, P9-7): the page as the canvas and Preview draw it, photographed by
 * Browser Rendering. Only the web app calls this, after a click in the editor, with the user's
 * room token; agents and MCP have no tool for it. Loaded lazily (it needs the compiler).
 */
import { PLANS } from "@zerocanvas/billing";
import { compile, loadWorkerCompiler } from "@zerocanvas/compiler-wasm/worker";
import { googleCssUrl } from "@zerocanvas/integrations";
import { own, type ProjectDocument } from "@zerocanvas/model";
import {
  EXPORT_MAX_PIXELS,
  imageExportInput,
  type RoomClaims,
  verifyRoomToken,
} from "@zerocanvas/protocol";
import { fontFamilies } from "@zerocanvas/renderer";
import { browserShooter } from "./browser.ts";
import type { ExportGate } from "./export-limit.ts";
import type { WorkerSecrets } from "./index.ts";
import { screenshotHtml } from "./screenshot.ts";

/** Never resolved: the browser's request for it is answered from R2. */
const ASSETS = "https://assets.invalid/";
const MAX_ASSET_BYTES = 20 * 1024 * 1024;

const fail = (status: number, code: string) => Response.json({ code }, { status });

export async function exportImage(
  request: Request,
  env: Env & WorkerSecrets,
  allowed: ExportGate,
): Promise<Response> {
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const verified = token ? await verifyRoomToken(token, env.ROOM_TOKEN_SECRET) : null;
  if (!verified?.ok) return fail(401, "UNAUTHENTICATED");
  const { claims } = verified;
  const parsed = imageExportInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail(400, "INVALID_INPUT");
  const input = parsed.data;
  if (input.scale > PLANS[claims.plan].limits.imageExportMaxScale)
    return fail(403, "LIMIT_REACHED");
  if (!(await allowed(claims.ws, "image_exports"))) return fail(429, "RATE_LIMITED");

  const room = env.PROJECT_ROOM.getByName(claims.pid) as unknown as {
    agentDocument(claims: RoomClaims): Promise<ProjectDocument>;
  };
  const doc = await room.agentDocument(claims);
  const width = doc.breakpoints[input.breakpoint]?.width;
  if (width && width * input.scale > EXPORT_MAX_PIXELS) return fail(422, "TOO_LARGE");
  if (!width || !doc.pages.some((p) => p.id === input.pageId)) return fail(404, "NOT_FOUND");

  loadWorkerCompiler();
  const html = screenshotHtml(
    doc,
    compile(doc),
    input,
    (id) => (own(doc.assets, id) ? ASSETS + encodeURIComponent(id) : null),
    googleCssUrl(fontFamilies(doc)),
  );
  const image = await browserShooter(env.BROWSER)(html, {
    width,
    nodeId: input.nodeId,
    scale: input.scale,
    type: input.format,
    quality: input.quality,
    maxHeight: Math.floor(EXPORT_MAX_PIXELS / input.scale),
    async image(url) {
      const asset = url.startsWith(ASSETS)
        ? own(doc.assets, decodeURIComponent(url.slice(ASSETS.length)))
        : undefined;
      // Workspace prefix added here, as everywhere: a document can't name another tenant's keys.
      const file = asset && (await env.FILES.get(`ws/${claims.ws}/${asset.key}`));
      if (!asset || !file || file.size > MAX_ASSET_BYTES) return null;
      return { mime: asset.mime, bytes: await file.arrayBuffer() };
    },
  });
  if (!image) return fail(422, "TOO_LARGE");
  return new Response(image, { headers: { "content-type": `image/${input.format}` } });
}
