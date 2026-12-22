/**
 * `prepare_image_upload` (P7-12, ARCHITECTURE §9): the agent gets a one-time URL on the app and
 * sends the image there itself. The bytes never pass through the MCP worker or the model's
 * context, and ZeroCanvas never fetches a URL the agent names (no upload-from-URL: that would
 * be server-side request forgery). The app runs the editor's upload checks and adds the asset
 * to the document (`apps/web/src/lib/server/mcp-uploads.ts`).
 */
import { limitFor, PLANS, type PlanId } from "@zerocanvas/billing";
import { MCP_UPLOAD_PATH, MCP_UPLOAD_TTL_SECONDS, signMcpUploadToken } from "@zerocanvas/protocol";
import { z } from "zod";

const MB = 1024 * 1024;
const size = (n: number) =>
  n >= MB ? `${Math.round((n / MB) * 10) / 10} MB` : `${Math.ceil(n / 1024)} KB`;

export const PREPARE_IMAGE_UPLOAD = "prepare_image_upload";

export const prepareImageUploadDescription = [
  "Get a one-time URL to add one image file (PNG, JPEG, WebP, GIF or SVG) to the project's assets.",
  "Then send the file's raw bytes as the body of an HTTP PUT (POST works too) to that URL:",
  'no Authorization header, no multipart form, e.g. `curl -sS -X PUT --data-binary @hero.png "<url>"`.',
  `The URL works once and expires ${MCP_UPLOAD_TTL_SECONDS / 60} minutes after it is issued.`,
  `Largest file: the plan's per-file size (${size(PLANS.free.limits.assetFileBytes)} on Free, ${size(PLANS.pro.limits.assetFileBytes)} on Pro; the result says which), within the workspace's storage.`,
  "The bytes must match the file name's extension; SVGs are sanitized.",
  'The JSON reply has asset.id (and removed, if an SVG had parts taken out); the image is then in list_assets, and insert_nodes places it with <Image asset="<id>" alt="…" />.',
  "Only files you have locally: there is no upload from a web address.",
].join(" ");

export const prepareImageUploadInput = z.object({
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/\.(png|jpe?g|webp|gif|svg)$/i, "End the name in .png, .jpg, .webp, .gif or .svg")
    .describe('File name with its extension, e.g. "hero.png"'),
  bytes: z.number().int().positive().describe("The file's size in bytes"),
});

type AssetUsage = { usage(): Promise<{ bytes: number; files: number }> };

/** The plan refuses this file before any URL is issued, as the editor's upload does. */
export async function uploadRefusal(
  plan: PlanId,
  assets: AssetUsage,
  bytes: number,
): Promise<string | null> {
  const fileBytes = limitFor(plan, "assetFileBytes");
  if (bytes > fileBytes)
    return `This file is ${size(bytes)}. The ${PLANS[plan].name} plan allows files up to ${size(fileBytes)}.`;
  const files = limitFor(plan, "assetFiles");
  const storage = limitFor(plan, "assetStorageBytes");
  const used = await assets.usage();
  if (used.files >= files || used.bytes + bytes > storage) {
    const what =
      used.files >= files
        ? `${used.files} of ${files} files`
        : `${size(used.bytes)} of ${size(storage)}`;
    return `The workspace's storage is full (${what}). Delete unused assets in the editor or upgrade to upload more.`;
  }
  return null;
}

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export async function issueMcpUpload(input: {
  plan: PlanId;
  userId: string;
  workspaceId: string;
  projectId: string;
  fileName: string;
  appUrl: string;
  secret: string;
  now?: number;
}): Promise<{ url: string; expiresAt: number; maxBytes: number; text: string }> {
  const max = limitFor(input.plan, "assetFileBytes");
  const { token, expiresAt } = await signMcpUploadToken(
    {
      sub: input.userId,
      ws: input.workspaceId,
      pid: input.projectId,
      name: input.fileName,
      max,
      jti: b64u(crypto.getRandomValues(new Uint8Array(18))),
    },
    input.secret,
    input.now,
  );
  const url = new URL(`${MCP_UPLOAD_PATH}${token}`, input.appUrl).toString();
  const text = [
    `Upload URL for ${JSON.stringify(input.fileName)} (one use, expires ${new Date(expiresAt).toISOString()}):`,
    url,
    `Send the raw file bytes as the body of a PUT (or POST), at most ${size(max)}, with no Authorization header and no multipart form:`,
    `curl -sS -X PUT --data-binary @${JSON.stringify(input.fileName)} "${url}"`,
    'The reply is JSON with asset.id. Then use <Image asset="<id>" alt="…" /> in insert_nodes. If the reply is an error, fix the file and call prepare_image_upload again.',
  ].join("\n");
  return { url, expiresAt, maxBytes: max, text };
}

export const ADD_SVG = "add_svg";
/** Markup passes through the model's context, so this is about sense, not the plan's file size. */
export const ADD_SVG_MAX_CHARS = 200_000;

export const addSvgDescription = [
  "Save SVG markup you wrote (a logo, icon, illustration or pattern) as an image in the project's assets.",
  "Give it a viewBox. Scripts, styles, animation, foreignObject and external references are removed: set fill and stroke as attributes.",
  'The reply has the asset id and names anything removed; insert_nodes places it with <Image asset="<id>" alt="…" />.',
  "For photos and other bitmaps, generate the file with your own tools and send it with prepare_image_upload.",
].join(" ");

export const addSvgInput = z.object({
  name: z.string().trim().min(1).max(200).describe('Asset name, e.g. "Logo mark"'),
  svg: z
    .string()
    .max(ADD_SVG_MAX_CHARS)
    .regex(/^\s*<svg[\s/>]/, "Start with <svg: no XML declaration, DOCTYPE or comment before it")
    .describe("One complete <svg> element, and nothing before it"),
});

const uploadReply = z.union([
  z.object({
    asset: z.object({ id: z.string(), width: z.number(), height: z.number(), bytes: z.number() }),
    // Absent when nothing was removed, and from an app deployed before it was reported.
    removed: z.array(z.string()).default([]),
  }),
  z.object({ error: z.object({ message: z.string() }) }),
]);

/**
 * `add_svg` (P7-14): the agent's markup goes to the app through the same one-time upload as a
 * file, so the sanitizer, plan limits and hourly cap have one implementation. Only the app's own
 * address is fetched, and the URL is never shown.
 */
export async function addSvg(
  input: Omit<Parameters<typeof issueMcpUpload>[0], "fileName"> & {
    name: string;
    body: Uint8Array;
  },
): Promise<{ ok: boolean; text: string }> {
  const { name, body, ...issue } = input;
  const fileName = /\.svg$/i.test(name) ? name : `${name}.svg`;
  const { url } = await issueMcpUpload({ ...issue, fileName });
  const failed = { ok: false, text: "The SVG couldn't be saved. Try again in a moment." };
  try {
    const res = await fetch(url, {
      method: "PUT",
      body: body as Uint8Array<ArrayBuffer>,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const reply = uploadReply.safeParse(await res.json());
    if (!reply.success) return failed;
    if ("error" in reply.data) return { ok: false, text: reply.data.error.message };
    const { id, width, height, bytes } = reply.data.asset;
    const { removed } = reply.data;
    const note = removed.length
      ? ` Removed for safety: ${removed.join(", ")}. If the picture needs it, redraw that part with plain shapes and attributes.`
      : "";
    return {
      ok: true,
      text: `Added ${JSON.stringify(fileName)} (${width}x${height}, ${size(bytes)}). Place it with <Image asset="${id}" alt="…" /> in insert_nodes.${note}`,
    };
  } catch (e) {
    // The URL holds the token: log the kind of failure only.
    console.error("MCP add_svg upload failed", { error: e instanceof Error ? e.name : "unknown" });
    return failed;
  }
}
