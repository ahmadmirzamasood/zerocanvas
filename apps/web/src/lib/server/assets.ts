import "server-only";
/**
 * Asset uploads and serving (PRD F14, SECURITY "Uploads", T4). Flow:
 * 1. `issueUpload`: the signed-in user asks to upload a file to a project; the plan's per-file
 *    size is checked and a 10-minute signed upload URL comes back.
 * 2. `receiveUpload`: the upload URL accepts the bytes. Magic bytes decide the type, polyglots
 *    and mislabelled files are refused, SVGs are rebuilt by the sanitizer, the size is read from
 *    the header, and the file is stored content-addressed in R2 under the workspace prefix. The
 *    D1 row is inserted only if the workspace stays within its file count and storage.
 * 3. `serveFile`: files are served only to members of the project's workspace, with the
 *    sniffed type, `nosniff` and a sandbox CSP, so even an SVG can't run script if opened.
 */
import type { WorkspaceContext } from "@zerocanvas/auth";
import type { PlanState } from "@zerocanvas/billing";
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import { type AssetRow, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import {
  cloudflareImages,
  type ImagesBinding,
  imageSize,
  originalImages,
  sanitizeSvg,
  sniffUpload,
  variantWidth,
} from "@zerocanvas/integrations";
import type { Asset } from "@zerocanvas/model";
import {
  type AssetUsageDto,
  type CopyAssetsInput,
  type CreateUploadInput,
  copyAssetsInput,
  signUploadToken,
  type UploadTicket,
  verifyUploadToken,
} from "@zerocanvas/protocol";
import { ApiFailure, notFound } from "./api";
import type { ServerContext } from "./context";
import { parseProjectId } from "./projects";

const MB = 1024 * 1024;

function limits(ctx: { workspace: PlanState }) {
  const plan = planForWorkspace(ctx.workspace);
  return {
    plan,
    fileBytes: limitFor(plan, "assetFileBytes"),
    files: limitFor(plan, "assetFiles"),
    bytes: limitFor(plan, "assetStorageBytes"),
  };
}

const size = (n: number) =>
  n >= MB ? `${Math.round((n / MB) * 10) / 10} MB` : `${Math.ceil(n / 1024)} KB`;

/** Upload URLs are signed with a key derived from the auth secret (`@zerocanvas/protocol`). */
function uploadSecret(server: ServerContext): string {
  return server.authEnv.BETTER_AUTH_SECRET;
}

async function activeProject(ctx: WorkspaceContext, projectId: string) {
  const project = await ctx.repos.projects.get(parseProjectId(projectId));
  if (!project) throw notFound();
  return project;
}

/** A tiny file can declare an enormous picture that exhausts whatever decodes it. */
const MAX_IMAGE_PIXELS = 100_000_000;

/** Files added per workspace and hour, across uploads and photo imports. */
export const UPLOADS_PER_HOUR = 200;

/**
 * Abuse limit, not a plan limit (SECURITY "Abuse / cost"): storage quotas cap what is kept,
 * this caps upload-and-delete churn. One D1 statement, so parallel uploads can't pass it.
 */
export async function countUpload(
  repos: Pick<ReturnType<typeof forWorkspace>, "usage">,
  now: Date = new Date(),
  max: number = UPLOADS_PER_HOUR,
) {
  const hour = now.toISOString().slice(0, 13);
  if ((await repos.usage.incrementWithinLimit(hour, "uploads", 1, max)) === null)
    throw new ApiFailure("RATE_LIMITED", `You can add ${max} files an hour. Try again later.`, 429);
}

export async function issueUpload(
  server: ServerContext,
  ctx: WorkspaceContext,
  projectId: string,
  input: CreateUploadInput,
): Promise<UploadTicket> {
  const project = await activeProject(ctx, projectId);
  const l = limits(ctx);
  if (input.bytes > l.fileBytes)
    throw new ApiFailure(
      "LIMIT_REACHED",
      `This file is ${size(input.bytes)}. Your plan allows files up to ${size(l.fileBytes)}.`,
      403,
      { plan: l.plan, limit: "assetFileBytes", max: l.fileBytes },
    );
  const usage = await ctx.repos.assets.usage();
  if (usage.files >= l.files || usage.bytes + input.bytes > l.bytes) throw storageFull(l, usage);
  const { token, expiresAt } = await signUploadToken(
    { sub: ctx.user.id, ws: ctx.workspace.id, pid: project.id, name: input.name, max: l.fileBytes },
    uploadSecret(server),
  );
  return { url: `/api/uploads/${token}`, expiresAt, maxBytes: l.fileBytes };
}

function storageFull(l: ReturnType<typeof limits>, usage: { bytes: number; files: number }) {
  const what =
    usage.files >= l.files
      ? `${usage.files} of ${l.files} files`
      : `${size(usage.bytes)} of ${size(l.bytes)}`;
  return new ApiFailure(
    "LIMIT_REACHED",
    `Your storage is full (${what}). Delete unused assets or upgrade to upload more.`,
    403,
    { plan: l.plan, limit: usage.files >= l.files ? "assetFiles" : "assetStorageBytes" },
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads at most `max` bytes; a longer body is refused without buffering all of it. */
export async function readCapped(request: Request, max: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) throw tooLarge(max);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw tooLarge(max);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const tooLarge = (max: number) =>
  new ApiFailure("LIMIT_REACHED", `This file is larger than ${size(max)}, your plan's limit.`, 413);

export async function receiveUpload(
  server: ServerContext,
  token: string,
  request: Request,
  newId: () => string,
): Promise<Asset> {
  const verified = await verifyUploadToken(token, uploadSecret(server));
  if (!verified.ok)
    throw verified.reason === "expired"
      ? new ApiFailure("UPLOAD_EXPIRED", "This upload link has expired. Try the upload again.", 410)
      : new ApiFailure("UPLOAD_REJECTED", "This upload link isn't valid.", 403);
  const c = verified.claims;
  const repos = forWorkspace(server.db, c.ws);
  const project = await repos.projects.get(c.pid);
  if (!project) throw notFound();

  const { asset } = await storeFile(
    server,
    repos,
    project.id,
    { ws: c.ws, sub: c.sub },
    c.name,
    await readCapped(request, c.max),
    newId,
  );
  return asset;
}

/**
 * Checks, sanitizes and stores one file for a project, then records it within the plan's
 * storage (uploads, and stock photos copied into the project). `removed` names what the SVG
 * sanitizer left out; the names come from the file, so treat them as untrusted text.
 */
export async function storeFile(
  server: ServerContext,
  repos: ReturnType<typeof forWorkspace>,
  projectId: string,
  c: { ws: string; sub: string },
  fileName: string,
  input: Uint8Array,
  newId: () => string,
): Promise<{ asset: Asset; removed: string[] }> {
  // Checked here so uploads, a replayed upload link and photo imports all count.
  await countUpload(repos);
  let bytes = input;
  let removed: string[] = [];
  const sniffed = sniffUpload(bytes, fileName);
  if (!sniffed.ok)
    throw new ApiFailure("UPLOAD_REJECTED", sniffed.message, 415, { reason: sniffed.code });
  if (sniffed.mime === "image/svg+xml") {
    const clean = sanitizeSvg(new TextDecoder().decode(bytes));
    if (!clean.ok) throw new ApiFailure("UPLOAD_REJECTED", clean.message, 415, { reason: "SVG" });
    bytes = new TextEncoder().encode(clean.svg);
    removed = clean.removed;
  }
  const dims = imageSize(sniffed.mime, bytes);
  if (!dims)
    throw new ApiFailure("UPLOAD_REJECTED", "This image file is damaged or incomplete.", 415, {
      reason: "DIMENSIONS",
    });
  // SVG is drawn from shapes: its declared size costs nothing to read.
  if (sniffed.mime !== "image/svg+xml" && dims.width * dims.height > MAX_IMAGE_PIXELS)
    throw new ApiFailure(
      "UPLOAD_REJECTED",
      "This image is over 100 megapixels. Resize it and try again.",
      415,
      { reason: "DIMENSIONS" },
    );
  const sha = await sha256Hex(bytes);
  const key = `assets/${sha}.${sniffed.ext}`;
  const objectKey = `ws/${c.ws}/${key}`;
  if (!(await server.env.FILES.head(objectKey)))
    await server.env.FILES.put(objectKey, bytes, {
      httpMetadata: { contentType: sniffed.mime },
      sha256: sha,
    });
  // Uploads carry a token, not a session: read the plan from the workspace row now, so a
  // downgrade since the token was issued applies.
  const workspace = await workspacesRepo(server.db).get(c.ws);
  if (!workspace) throw notFound();
  const l = limits({ workspace });
  const id = newId();
  const name = [...fileName]
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join("")
    .slice(0, 255);
  const row = await repos.assets.createWithinLimits(
    {
      id,
      projectId,
      r2Key: key,
      name,
      mime: sniffed.mime,
      bytes: bytes.byteLength,
      width: dims.width,
      height: dims.height,
      sha256: sha,
      createdBy: c.sub,
    },
    { maxFiles: l.files, maxBytes: l.bytes },
  );
  if ("limitReached" in row) {
    // The object may be new and now unreferenced; leave it if any project of the workspace
    // uses it (a concurrent upload or copy of the same file elsewhere, P4B-12).
    if (!(await repos.assets.keyInUse(key))) await server.env.FILES.delete(objectKey);
    throw storageFull(l, await repos.assets.usage());
  }
  return { asset: toAsset(row), removed };
}

export function toAsset(row: AssetRow): Asset {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime as Asset["mime"],
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    key: row.r2Key,
  };
}

export type CopyAssetsResult = {
  /** Source asset id → the target project's asset for the same stored file. */
  assets: Record<string, Asset>;
  /** Assets that stay behind, with what to tell the user. */
  refused: { id: string; message: string }[];
};

/**
 * Brings assets of another project of the same workspace into this one, for a paste
 * (P4B-12). Files are stored once per workspace by content, so a copy is a new row pointing
 * at the same R2 object: it adds no storage, and deleting either project's asset keeps the
 * object while the other row exists (`deleteAsset`). Both projects are looked up in the
 * caller's workspace, so nothing crosses workspaces. Each file still has to fit the plan as
 * it is now: its per-file size, and the file count and storage if the object were new
 * (it can be, when the source row went meanwhile).
 */
export async function copyAssets(
  ctx: WorkspaceContext,
  projectId: string,
  input: CopyAssetsInput,
  newId: () => string,
): Promise<CopyAssetsResult> {
  const { sourceProjectId, assetIds } = copyAssetsInput.parse(input);
  const target = await activeProject(ctx, projectId);
  const source = await activeProject(ctx, sourceProjectId);
  const l = limits(ctx);
  const out: CopyAssetsResult = { assets: {}, refused: [] };
  const refuse = (id: string, message: string) => out.refused.push({ id, message });
  for (const id of assetIds) {
    const row = await ctx.repos.assets.get(source.id, id);
    if (!row) {
      refuse(id, "Its file isn't in the project it was copied from any more.");
      continue;
    }
    const have = await ctx.repos.assets.findByKey(target.id, row.r2Key);
    if (have) {
      out.assets[id] = toAsset(have);
      continue;
    }
    if (row.bytes > l.fileBytes) {
      refuse(
        id,
        `This file is ${size(row.bytes)}. Your plan allows files up to ${size(l.fileBytes)}.`,
      );
      continue;
    }
    try {
      await countUpload(ctx.repos);
    } catch (e) {
      refuse(id, e instanceof Error ? e.message : "Too many files added. Try again later.");
      continue;
    }
    const created = await ctx.repos.assets.createWithinLimits(
      {
        id: newId(),
        projectId: target.id,
        r2Key: row.r2Key,
        name: row.name,
        mime: row.mime,
        bytes: row.bytes,
        width: row.width,
        height: row.height,
        sha256: row.sha256,
        createdBy: ctx.user.id,
      },
      { maxFiles: l.files, maxBytes: l.bytes },
    );
    if ("limitReached" in created) {
      refuse(id, storageFull(l, await ctx.repos.assets.usage()).message);
      continue;
    }
    out.assets[id] = toAsset(created);
  }
  return out;
}

export async function storageUsage(ctx: WorkspaceContext): Promise<AssetUsageDto> {
  const l = limits(ctx);
  const u = await ctx.repos.assets.usage();
  const fin = (n: number) => (Number.isFinite(n) ? n : null);
  return { ...u, maxBytes: fin(l.bytes), maxFiles: fin(l.files), maxFileBytes: fin(l.fileBytes) };
}

export async function deleteAsset(
  server: ServerContext,
  ctx: WorkspaceContext,
  projectId: string,
  assetId: string,
): Promise<void> {
  const project = await activeProject(ctx, projectId);
  const r = await ctx.repos.assets.delete(project.id, assetId);
  if (!r.deleted) throw notFound();
  if (!r.keyStillUsed) await server.env.FILES.delete(`ws/${ctx.workspace.id}/${r.deleted.r2Key}`);
}

const KEY = /^assets\/[0-9a-f]{64}\.(png|jpg|webp|gif|svg)$/;

/** Serves a project's file to members of its workspace only. */
export async function serveFile(
  server: ServerContext,
  ctx: WorkspaceContext,
  projectId: string,
  key: string,
  width: number | null,
): Promise<Response> {
  if (!KEY.test(key)) throw notFound();
  const project = await activeProject(ctx, projectId);
  const row = await ctx.repos.assets.findByKey(project.id, key);
  if (!row) throw notFound();
  const object = await server.env.FILES.get(`ws/${ctx.workspace.id}/${key}`);
  if (!object) throw notFound();
  const images = (server.env as unknown as { IMAGES?: ImagesBinding }).IMAGES;
  const w = variantWidth(width);
  const variants = images ? cloudflareImages(images) : originalImages;
  const out =
    w && w < row.width
      ? await variants.variant(object.body, row.mime, w)
      : { body: object.body, contentType: row.mime };
  return new Response(out.body, {
    headers: {
      "content-type": out.contentType,
      "x-content-type-options": "nosniff",
      // Even opened directly, a file is inert: no script, no plugins, no forms.
      "content-security-policy":
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "content-disposition": `inline; filename="${row.name.replace(/[^\w.-]+/g, "_")}"`,
      "cache-control": "private, max-age=31536000, immutable",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
