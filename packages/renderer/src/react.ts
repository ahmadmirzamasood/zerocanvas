/**
 * React output for the renderer. Plain `createElement` (no JSX) so the same module also runs
 * under Node's type stripping (the parity script renders it with `renderToStaticMarkup`).
 */
import type { BreakpointId, ProjectDocument } from "@zerocanvas/model";
import { type CSSProperties, createElement, type ReactNode, useMemo } from "react";
import { type FrameCss, type FrameSheets, frameStylesheets } from "./css.ts";
import { buildPageTree, type RChild, type RElement, type TreeOptions } from "./tree.ts";

function styleObject(style: string): CSSProperties {
  const out: Record<string, string> = {};
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl
      .slice(0, i)
      .trim()
      .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    out[prop] = decl.slice(i + 1).trim();
  }
  return out as CSSProperties;
}

export function toReact(node: RChild, key?: number): ReactNode {
  if (typeof node === "string") return node;
  const { style, ...rest } = node.attrs;
  const props: Record<string, unknown> = { ...rest, key };
  if (typeof style === "string") props.style = styleObject(style);
  const children = node.children.map((c, i) => toReact(c, i));
  return createElement(node.tag, props, ...(children.length ? children : []));
}

/** The compiler's CSS, with per-element animations and `animations.css` (P6A-4). */
export type CompiledCss = FrameCss;

export type RenderedFrameProps = {
  doc: ProjectDocument;
  output: CompiledCss;
  pageId: string;
  breakpoint: BreakpointId;
  options?: TreeOptions;
  /** Layers whose style is changing: they get their own stylesheet, which is cheap to replace. */
  live?: ReadonlySet<string>;
};

/** One breakpoint frame: the page rendered at the breakpoint width with its own cascade. */
export function RenderedFrame(props: RenderedFrameProps): ReactNode {
  const { doc, output, pageId, breakpoint, options, live = NONE } = props;
  const sheets = useMemo(
    () => frameStylesheets(doc, output, breakpoint, live),
    [doc, output, breakpoint, live],
  );
  // The same elements while only the styles change (a value being dragged), so React skips them.
  const body = useMemo(
    () => pageElements(buildPageTree(doc, pageId, options)),
    [doc, pageId, options],
  );
  return frameElement(doc, breakpoint, sheets, body);
}

/** Same as `RenderedFrame` without hooks, for server rendering and tests. */
export function renderFrame(props: RenderedFrameProps): ReactNode {
  const { doc, output, pageId, breakpoint, options, live = NONE } = props;
  return frameElement(
    doc,
    breakpoint,
    frameStylesheets(doc, output, breakpoint, live),
    pageElements(buildPageTree(doc, pageId, options)),
  );
}

const NONE: ReadonlySet<string> = new Set();
const pageElements = (tree: RElement | null): ReactNode => (tree ? toReact(tree) : null);

function frameElement(
  doc: ProjectDocument,
  breakpoint: BreakpointId,
  sheets: FrameSheets,
  body: ReactNode,
): ReactNode {
  const width = doc.breakpoints[breakpoint]?.width ?? 0;
  return createElement(
    "div",
    // `lang` as on the site's <html>: browsers pick fallback fonts by language.
    { "data-zc-frame": breakpoint, lang: doc.settings.lang, style: { width } },
    createElement("style", null, sheets.sheet),
    sheets.tokens ? createElement("style", null, sheets.tokens) : null,
    sheets.live ? createElement("style", null, sheets.live) : null,
    body,
  );
}
