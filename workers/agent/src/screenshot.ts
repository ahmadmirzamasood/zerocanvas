/**
 * The screenshot tool (ARCHITECTURE §9, P7-3): the page rendered by the same renderer as the
 * canvas (`renderFrame` + the compiler's CSS), photographed by Browser Rendering at the
 * breakpoint width. Uploaded images are inlined as data URLs from R2, so the browser needs no
 * credentials and never reaches the app.
 */
import type { Screenshot, ScreenshotInput } from "@zerocanvas/agent-tools";
import type { CompileOutput } from "@zerocanvas/compiler-wasm";
import type { ProjectDocument } from "@zerocanvas/model";
import { renderFrame } from "@zerocanvas/renderer";
import { renderToStaticMarkup } from "react-dom/server";

/** The tallest page part a screenshot covers; the model rarely needs more. */
export const SCREENSHOT_MAX_HEIGHT = 4_000;

/** A whole HTML document with one breakpoint frame, as the canvas draws it. */
/** Variables (`tokens.css`) per framework: the canvas reads them from the generated files. */
const TOKENS = { nextjs: "app/tokens.css", astro: "src/styles/tokens.css" } as const;

export function screenshotHtml(
  doc: ProjectDocument,
  output: Pick<CompileOutput, "css" | "instanceCss" | "files">,
  input: Pick<ScreenshotInput, "pageId" | "breakpoint">,
  assetUrl: (assetId: string) => string | null = () => null,
  fontCssUrl: string | null = null,
): string {
  const frame = renderToStaticMarkup(
    renderFrame({
      doc,
      output: {
        css: output.css,
        instanceCss: output.instanceCss,
        tokens: output.files[TOKENS[doc.framework]],
      },
      pageId: input.pageId,
      breakpoint: input.breakpoint,
      options: { assetUrl },
    }),
  );
  return `<!doctype html><html lang="${doc.settings.lang}"><head><meta charset="utf-8">${fontCssUrl ? `<link rel="stylesheet" href="${fontCssUrl.replaceAll("&", "&amp;")}">` : ""}<style>html,body{margin:0;background:#fff}</style></head><body>${frame}</body></html>`;
}

/** What the tool needs from Browser Rendering; `@cloudflare/puppeteer` provides it. */
export type Shooter = (
  html: string,
  opts: {
    width: number;
    nodeId?: string;
    scale?: number;
    type?: "png" | "jpeg" | "webp";
    quality?: number;
    /** Nothing taller (or a missing `nodeId`) is photographed: the answer is null. */
    maxHeight?: number;
    /** The project's images by URL. Also turns on web fonts. */
    image?: (url: string) => Promise<{ mime: string; bytes: ArrayBuffer } | null>;
  },
) => Promise<Uint8Array | null>;

export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** PNG width and height from its IHDR chunk. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

export async function takeScreenshot(
  shoot: Shooter,
  doc: ProjectDocument,
  output: Pick<CompileOutput, "css" | "instanceCss" | "files">,
  input: ScreenshotInput,
  assetUrl?: (assetId: string) => string | null,
): Promise<Screenshot> {
  const width = doc.breakpoints[input.breakpoint]?.width ?? doc.breakpoints.desktop.width;
  const png = await shoot(screenshotHtml(doc, output, input, assetUrl), {
    width,
    nodeId: input.nodeId,
  });
  if (!png) throw new Error("No screenshot");
  return { mediaType: "image/png", data: base64(png), ...pngSize(png) };
}
