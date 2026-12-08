"use client";

/**
 * Inline text editing on the canvas (P4B-7). The frame keeps drawing the real element, from a
 * draft document, so what you see while typing is the site's own text with its own styles and
 * the frame reflows as it grows. On top sits a textarea laid out like that element (same box,
 * font and spacing, scaled with the camera) whose text is transparent: it only supplies the
 * caret, the selection and the keyboard. Escape or a click outside ends the edit; the editor
 * commits one op if the text changed.
 */
import type { BreakpointId } from "@zerocanvas/model";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TextTarget } from "./inline-text.ts";

export type TextEdit = {
  target: TextTarget;
  /** The frame it is edited in; the text itself is shared by every breakpoint. */
  bp: BreakpointId;
  original: string;
  draft: string;
  /** Where the caret starts (a plain-text offset), from the double-click. */
  caret: number;
};

/**
 * The text the canvas draws for `draft`: a trailing line break (or no text at all) gets a
 * zero-width space, because an element ending in `<br>` (or empty) has no line for the caret.
 */
export const drawnDraft = (draft: string) =>
  draft === "" || draft.endsWith("\n") ? `${draft}​` : draft;

/** The rendered element of a target in one breakpoint frame. */
export function textElement(
  world: HTMLElement | null,
  bp: BreakpointId,
  target: TextTarget,
): HTMLElement | null {
  if (!world) return null;
  const frame = world.querySelector(`[data-frame="${CSS.escape(bp)}"]`);
  if (!frame) return null;
  if (target.kind === "node")
    return frame.querySelector<HTMLElement>(`[data-zc-node="${CSS.escape(target.nodeId)}"]`);
  const inst = frame.querySelector<HTMLElement>(
    `[data-zc-node="${CSS.escape(target.instanceId)}"]`,
  );
  if (!inst) return null;
  const layer = CSS.escape(target.layerId);
  return inst.matches(`[data-zc-c="${layer}"]`)
    ? inst
    : inst.querySelector<HTMLElement>(`[data-zc-c="${layer}"]`);
}

/**
 * The component text layer under a point inside a rendered instance: the deepest element of the
 * instance's own tree (not of an instance nested in it) whose box holds the point.
 */
export function instanceLayerAt(instance: HTMLElement, x: number, y: number): string | null {
  const candidates = [instance, ...instance.querySelectorAll<HTMLElement>("[data-zc-c]")];
  let found: string | null = null;
  for (const el of candidates) {
    const id = el.dataset.zcC;
    if (!id || el.closest("[data-zc-node]") !== instance) continue;
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) found = id;
  }
  return found;
}

/** The plain-text offset of a DOM caret position inside a rendered text element. */
function plainOffset(root: HTMLElement, node: globalThis.Node, offset: number): number | null {
  if (!root.contains(node)) return null;
  let count = 0;
  const walk = (n: globalThis.Node): boolean => {
    if (n === node && n.nodeType === globalThis.Node.TEXT_NODE) {
      count += offset;
      return true;
    }
    if (n === node) {
      for (const [i, child] of [...n.childNodes].entries()) {
        if (i >= offset) return true;
        walk(child);
      }
      return true;
    }
    if (n.nodeType === globalThis.Node.TEXT_NODE) count += n.textContent?.length ?? 0;
    else if (n.nodeName === "BR") count += 1;
    else for (const child of n.childNodes) if (walk(child)) return true;
    return false;
  };
  walk(root);
  return count;
}

/** Where a click at (x, y) falls in the element's text, or null. `layer` is hidden meanwhile. */
export function caretAt(
  el: HTMLElement,
  layer: HTMLElement | null,
  x: number,
  y: number,
): number | null {
  // The canvas overlay sits above the frames; hit-test through it for this one call.
  const before = layer?.style.pointerEvents ?? "";
  if (layer) layer.style.pointerEvents = "none";
  try {
    // Firefox and Chromium ≥ 128 have the standard call; older WebKit only the other one.
    const doc = el.ownerDocument as unknown as {
      caretPositionFromPoint?: (x: number, y: number) => CaretPosition | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    if (doc.caretPositionFromPoint) {
      const p = doc.caretPositionFromPoint(x, y);
      return p ? plainOffset(el, p.offsetNode, p.offset) : null;
    }
    const r = doc.caretRangeFromPoint?.(x, y);
    return r ? plainOffset(el, r.startContainer, r.startOffset) : null;
  } finally {
    if (layer) layer.style.pointerEvents = before;
  }
}

/** Computed styles that decide where text and the caret fall. */
const COPIED = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontStretch",
  "fontVariant",
  "fontKerning",
  "fontFeatureSettings",
  "fontVariationSettings",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textAlign",
  "textIndent",
  "textTransform",
  "direction",
  "overflowWrap",
  "wordBreak",
  "hyphens",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
] as const;

type Placement = {
  /** Screen px, relative to the overlay. */
  left: number;
  top: number;
  /** Unscaled (world) px. */
  width: number;
  height: number;
  zoom: number;
  style: CSSProperties;
};

export function InlineTextEditor(props: {
  edit: TextEdit;
  world: HTMLElement | null;
  /** The overlay the editor is drawn in (screen space). */
  layer: HTMLElement | null;
  onDraft: (draft: string) => void;
  /** Escape or focus leaving: commit if the text changed. */
  onDone: () => void;
}) {
  const { edit, world, layer } = props;
  const area = useRef<HTMLTextAreaElement>(null);
  const [place, setPlace] = useState<Placement | null>(null);
  const done = useRef(false);

  // Follow the element every render: the draft reflows it, the camera moves it.
  useLayoutEffect(() => {
    const el = textElement(world, edit.bp, edit.target);
    if (!el || !layer) return;
    const r = el.getBoundingClientRect();
    const box = layer.getBoundingClientRect();
    // The frame's width is a whole number of px, so its ratio is exact (offsetWidth rounds).
    const fr = el.closest<HTMLElement>("[data-frame]");
    const zoom = fr && fr.offsetWidth > 0 ? fr.getBoundingClientRect().width / fr.offsetWidth : 1;
    const cs = getComputedStyle(el);
    const style: Record<string, string> = {};
    for (const k of COPIED) style[k] = cs[k];
    const next: Placement = {
      left: r.left - box.left,
      top: r.top - box.top,
      width: r.width / zoom,
      height: r.height / zoom,
      zoom,
      style: { ...style, caretColor: cs.color },
    };
    setPlace((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  });

  // Focus once placed, with the caret where the double-click was.
  const placed = place !== null;
  useEffect(() => {
    const ta = area.current;
    if (!placed || !ta) return;
    ta.focus({ preventScroll: true });
    const at = Math.min(Math.max(0, edit.caret), ta.value.length);
    ta.setSelectionRange(at, at);
  }, [placed, edit.caret]);

  const finish = () => {
    if (done.current) return;
    done.current = true;
    props.onDone();
  };

  const el = textElement(world, edit.bp, edit.target);
  // The element keeps spaces and breaks as the textarea does while it is edited.
  const frame = `[data-frame="${CSS.escape(edit.bp)}"]`;
  const t = edit.target;
  const selector =
    t.kind === "node"
      ? `${frame} [data-zc-node="${CSS.escape(t.nodeId)}"]`
      : [" ", ""]
          .map(
            (gap) =>
              `${frame} [data-zc-node="${CSS.escape(t.instanceId)}"]${gap}[data-zc-c="${CSS.escape(t.layerId)}"]`,
          )
          .join(",");

  return (
    <>
      <style>{`${selector}{white-space:pre-wrap !important;text-overflow:clip !important}`}</style>
      {place && el ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute outline outline-1 outline-[#0d99ff]"
            style={{
              left: place.left,
              top: place.top,
              width: place.width * place.zoom,
              height: place.height * place.zoom,
            }}
          />
          <textarea
            ref={area}
            data-testid="inline-text-editor"
            aria-label="Edit text"
            value={edit.draft}
            spellCheck={false}
            onChange={(e) => props.onDraft(e.target.value)}
            // Switching windows blurs too; the edit goes on when you come back.
            onBlur={() => {
              if (document.hasFocus()) finish();
            }}
            onKeyDown={(e) => {
              // Enter adds a line (the textarea's own behaviour); Escape ends the edit.
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                finish();
              }
            }}
            // A press inside moves the caret; it never starts a canvas gesture.
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute m-0 block resize-none overflow-hidden border-solid border-transparent bg-transparent p-0 text-transparent outline-none select-text selection:bg-[#0d99ff]/30"
            style={{
              ...place.style,
              left: place.left,
              top: place.top,
              width: place.width,
              height: place.height,
              boxSizing: "border-box",
              whiteSpace: "pre-wrap",
              transform: `scale(${place.zoom})`,
              transformOrigin: "0 0",
            }}
          />
        </>
      ) : null}
    </>
  );
}
