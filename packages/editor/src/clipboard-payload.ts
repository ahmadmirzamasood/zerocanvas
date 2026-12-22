/**
 * Layers on the system clipboard (P4B-1). Copy writes the payload into `text/html` (inside a
 * data attribute, base64) next to a plain-text version, so it survives the browser clipboard
 * between tabs and projects. Pasted content is untrusted: whatever another tab or app put on
 * the clipboard is decoded and validated here before the editor turns it into ops, and the
 * project room validates those ops again.
 */
import {
  assetSchema,
  componentSchema,
  idSchema,
  nodeSchema,
  pagePathSchema,
  projectIdSchema,
  variableSchema,
} from "@zerocanvas/model";
import { z } from "zod";

export const CLIPBOARD_FORMAT = "zerocanvas/layers";
/** Larger selections are refused at copy time rather than truncated. */
export const CLIPBOARD_MAX_BYTES = 5_000_000;

export const clipboardPayloadSchema = z.strictObject({
  format: z.literal(CLIPBOARD_FORMAT),
  version: z.literal(1),
  /**
   * The project copied from, so a paste into another project of the workspace can bring the
   * images along (P4B-12). Optional: payloads written before it still paste.
   */
  projectId: projectIdSchema.optional(),
  /** Top-level copied layers, in tree order; every id is in `nodes`. */
  roots: z.array(idSchema).min(1).max(1000),
  /** The copied layers and all their descendants. */
  nodes: z.array(nodeSchema).min(1).max(10_000),
  /** Components the layers use (also through other components), each with its layer tree. */
  components: z
    .array(z.strictObject({ component: componentSchema, nodes: z.array(nodeSchema).min(1) }))
    .max(500),
  /** Variables the layers and components are bound to. */
  variables: z.array(variableSchema).max(2000),
  /** Assets the layers use, so a paste can tell which ones the target project lacks. */
  assets: z.array(assetSchema).max(2000),
  /** Paths of pages that links point at, so a link can become a URL in another project. */
  pagePaths: z.record(idSchema, pagePathSchema),
});
export type ClipboardPayload = z.infer<typeof clipboardPayloadSchema>;

const ATTR = "data-zerocanvas-clipboard";

function toBase64(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(b64: string): string {
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The `text/html` flavour: the payload in an attribute, plus the text for other apps. */
export function encodeClipboardHtml(payload: ClipboardPayload, text: string): string | null {
  const b64 = toBase64(JSON.stringify(payload));
  if (b64.length > CLIPBOARD_MAX_BYTES) return null;
  const body = text
    .split("\n")
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
  return `<meta charset="utf-8"><div ${ATTR}="${b64}">${body}</div>`;
}

/** The payload inside clipboard HTML, or null when there is none or it isn't valid. */
export function decodeClipboardHtml(html: string): ClipboardPayload | null {
  if (html.length > CLIPBOARD_MAX_BYTES * 2) return null;
  const m = html.match(new RegExp(`${ATTR}="([A-Za-z0-9+/=]+)"`));
  if (!m?.[1]) return null;
  try {
    const parsed = clipboardPayloadSchema.safeParse(JSON.parse(fromBase64(m[1])));
    if (!parsed.success) return null;
    const ids = new Set(parsed.data.nodes.map((n) => n.id));
    return parsed.data.roots.every((r) => ids.has(r)) ? parsed.data : null;
  } catch {
    return null;
  }
}
