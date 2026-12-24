"use client";

/**
 * Selection, hover, drag, resize, snapping guides and measurements on the canvas
 * (PRD F4, ARCHITECTURE §8). Layer boxes are measured from the rendered frames into
 * frame-local world coordinates; overlays are drawn in screen space so lines stay one pixel
 * wide at any zoom. Gestures preview while the pointer moves and call `apply` once at the end;
 * a resize previews on the layer itself (`preview`).
 */
import {
  type FlowAxis,
  type Guide,
  HANDLES,
  type Handle,
  type Measure,
  measureBetween,
  type Point,
  type Rect,
  rectFromPoints,
  rectsTouch,
  type Spacing,
} from "@zerocanvas/layout";
import type { BreakpointId, Focal, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { cn } from "@zerocanvas/ui/lib/utils";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ASSET_DRAG_TYPE, type InsertDrop, insertDropAt } from "./asset-drop.ts";
import { type Camera, screenToWorld, worldRectToScreen } from "./camera.ts";
import { offsetIn, pinPoint } from "./comments.ts";
import { focalAt, focalFromPoint, focalOps } from "./focal.ts";
import type { FrameBox } from "./frames.ts";
import {
  type DragContext,
  type DragPreview,
  dragOps,
  dragPreview,
  type ResizeContext,
  resizeEndOps,
  resizePreview,
} from "./gestures.ts";
import {
  type Boxes,
  clickTarget,
  drillTarget,
  hitPath,
  marqueeBox,
  marqueeHits,
  marqueeSelection,
  selectionLevel,
} from "./hit.ts";
import { type TextTarget, textTargetAt } from "./inline-text.ts";
import {
  caretAt,
  InlineTextEditor,
  instanceLayerAt,
  type TextEdit,
  textElement,
} from "./inline-text-editor.tsx";
import type { Guides } from "./inspector/inspector.tsx";
import { same } from "./share-doc.ts";
import { parentMap } from "./tree.ts";
import { type LiveOutput, useLive } from "./use-compiled.ts";

/** Pointer travel (screen px) before a press becomes a drag. */
const DRAG_START = 3;
/** Snap distance on screen. */
const SNAP_PX = 6;

type Measured = Map<BreakpointId, { boxes: Map<string, Rect>; flows: Map<string, FlowAxis> }>;

/** How to measure a layer in frame pixels, inside a frame drawn at any zoom. */
function boxIn(frame: HTMLElement): (el: HTMLElement) => Rect {
  const fr = frame.getBoundingClientRect();
  const zoom = frame.offsetWidth > 0 ? fr.width / frame.offsetWidth : 1;
  return (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: (r.left - fr.left) / zoom,
      y: (r.top - fr.top) / zoom,
      width: r.width / zoom,
      height: r.height / zoom,
    };
  };
}

function measure(world: HTMLElement): Measured {
  const out: Measured = new Map();
  for (const frame of world.querySelectorAll<HTMLElement>("[data-frame]")) {
    const bp = frame.dataset.frame as BreakpointId;
    const box = boxIn(frame);
    const boxes = new Map<string, Rect>();
    const flows = new Map<string, FlowAxis>();
    for (const el of frame.querySelectorAll<HTMLElement>("[data-zc-node]")) {
      const id = el.dataset.zcNode as string;
      boxes.set(id, box(el));
      const cs = getComputedStyle(el);
      flows.set(
        id,
        cs.display.includes("grid")
          ? "grid"
          : cs.display.includes("flex") && cs.flexDirection.startsWith("row")
            ? "row"
            : "column",
      );
    }
    out.set(bp, { boxes, flows });
  }
  return out;
}

/** `known` with the boxes of `ids` as they are now; `known` itself when none of them moved. */
function remeasure(world: HTMLElement, known: Measured, ids: readonly string[]): Measured {
  let out = known;
  for (const frame of world.querySelectorAll<HTMLElement>("[data-frame]")) {
    const bp = frame.dataset.frame as BreakpointId;
    const box = boxIn(frame);
    for (const id of ids) {
      const el = frame.querySelector<HTMLElement>(`[data-zc-node="${CSS.escape(id)}"]`);
      const at = out.get(bp);
      if (!el || !at) continue;
      const now = box(el);
      if (same(at.boxes.get(id), now)) continue;
      out = new Map(out).set(bp, { ...at, boxes: new Map(at.boxes).set(id, now) });
    }
  }
  return out;
}

/**
 * How long a changing value must rest before every layer is measured again (ms). Longer than
 * `OTHERS_EVERY`, so the other frames show the value by then.
 */
const SETTLED = 150;

type Session =
  | {
      kind: "press";
      start: { x: number; y: number };
      bp: BreakpointId;
      world: Point;
      ids: string[];
    }
  | { kind: "drag"; ctx: DragContext; preview: DragPreview; frame: Rect }
  | {
      kind: "resize";
      ctx: ResizeContext;
      start: { x: number; y: number };
      rect: Rect;
      guides: Guide[];
      spacing: Spacing[];
      frame: Rect;
    }
  | {
      /** Dragging a cropped image's focal point marker (P4B-10). */
      kind: "focal";
      id: string;
      /** The image's box on screen; the point is the pointer's place in it. */
      screen: Rect;
      start: Focal;
      focal: Focal;
    }
  | {
      /** A press on the canvas or a frame's background: a click, or a drag-a-box (P4B-4). */
      kind: "marquee";
      /** World points (not frame-local): the box may start outside every frame. */
      start: Point;
      end: Point;
      screenStart: Point;
      moved: boolean;
      /** The one frame the box is limited to: where it started, or the first it reaches. */
      bp: BreakpointId | null;
      /** Shift: add to the selection. */
      additive: boolean;
      /** The selection if this turns out to be a click. */
      click: string[];
    };

export type SelectionLayerProps = {
  doc: ProjectDocument;
  pageRoot: string;
  camera: Camera;
  frames: FrameBox[];
  world: HTMLElement | null;
  /** Changes when the canvas draws something else than the compiled output (text being typed). */
  renderKey: unknown;
  /** The compiled output the canvas shows, with each draft of a value that is changing. */
  live: LiveOutput;
  editing: BreakpointId;
  onEditingChange: (bp: BreakpointId) => void;
  selection: string[];
  onSelectionChange: (ids: string[]) => void;
  apply: (ops: Op[]) => { message: string } | null;
  /** Shows ops on the canvas without applying them; null goes back to the document. */
  preview: (ops: Op[] | null) => void;
  /** Space is held: the canvas pans instead. */
  panning: boolean;
  guides?: Guides;
  /** Locked layers (and everything inside them) can't be picked on the canvas. */
  locked?: ReadonlySet<string>;
  /** Comment pins on this page (P8-1), and placing a new one. */
  comments?: CanvasComments;
  /** Dropping an asset or image files on the canvas (P4B-3); absent where it isn't allowed. */
  imageDrop?: ImageDrop;
  /** Double-click on a selected text layer edits it in place (P4B-7); absent when read-only. */
  onTextEdit?: (target: TextTarget, bp: BreakpointId, caret: number | null) => void;
  /** The text being edited in place, if any. */
  textEdit?: { edit: TextEdit; onDraft: (draft: string) => void; onDone: () => void } | null;
};

export type ImageDrop = {
  /** The ghost's size while an image is over a Free container. */
  size: { width: number; height: number };
  onDrop: (drop: InsertDrop, bp: BreakpointId, data: DataTransfer) => void;
};

export type CommentPin = {
  id: string;
  nodeId: string;
  breakpoint: BreakpointId;
  x: number;
  y: number;
  number: number;
  active: boolean;
  resolved: boolean;
};

export type CanvasComments = {
  pins: CommentPin[];
  /** Comment mode: a click pins a comment instead of selecting. */
  placing: boolean;
  onPlace: (at: { nodeId: string; breakpoint: BreakpointId; x: number; y: number }) => void;
  onOpen: (id: string) => void;
};

export function SelectionLayer(props: SelectionLayerProps) {
  const { doc, pageRoot, camera, frames, world, editing, selection } = props;
  const layer = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<Measured>(new Map());
  const [hover, setHover] = useState<{ bp: BreakpointId; id: string } | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [alt, setAlt] = useState(false);
  const [dropping, setDropping] = useState<{
    bp: BreakpointId;
    drop: Exclude<InsertDrop, { kind: "none" }>;
  } | null>(null);
  const parents = useMemo(() => parentMap(doc), [doc]);

  const output = useLive(props.live);
  // Re-measure after every render that could move layers, and when frames resize. While a value
  // is changing only the selection's outline is in use, so only that is measured each time;
  // measuring 300 layers in three frames took 17 ms for every color picked (P11-31).
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderKey and output stand for the content; a draft ends when the selection changes.
  useLayoutEffect(() => {
    if (!world) return;
    let settled: ReturnType<typeof setTimeout> | undefined;
    const all = () => setMeasured(measure(world));
    const run = () => {
      if (!output?.draft) return all();
      setMeasured((known) => remeasure(world, known, selection));
      clearTimeout(settled);
      settled = setTimeout(all, SETTLED);
    };
    run();
    const observer = new ResizeObserver(run);
    for (const f of world.querySelectorAll("[data-frame] > [data-zc-frame]")) observer.observe(f);
    return () => {
      observer.disconnect();
      clearTimeout(settled);
    };
  }, [world, props.renderKey, output, frames.length]);

  const frameRect = useCallback(
    (bp: BreakpointId) => frames.find((f) => f.breakpoint === bp)?.rect ?? null,
    [frames],
  );
  const toScreen = (bp: BreakpointId, r: Rect): Rect | null => {
    const f = frameRect(bp);
    return f ? worldRectToScreen(camera, { ...r, x: f.x + r.x, y: f.y + r.y }) : null;
  };

  /** Viewport point → frame under it and the frame-local world point. */
  const locate = (e: { clientX: number; clientY: number }) => {
    const box = layer.current?.getBoundingClientRect();
    if (!box) return null;
    const screen = { x: e.clientX - box.left, y: e.clientY - box.top };
    const w = screenToWorld(camera, screen);
    for (const f of frames) {
      const r = f.rect;
      if (w.x >= r.x && w.x <= r.x + r.width && w.y >= r.y && w.y <= r.y + r.height)
        return { bp: f.breakpoint, local: { x: w.x - r.x, y: w.y - r.y }, screen };
    }
    return { bp: null, local: w, screen };
  };

  const boxesOf = (bp: BreakpointId): Boxes => measured.get(bp)?.boxes ?? new Map();
  const pick = (bp: BreakpointId, p: Point): string[] => {
    const path = hitPath(doc, pageRoot, boxesOf(bp), p);
    const cut = path.findIndex((id) => props.locked?.has(id));
    return cut >= 0 ? path.slice(0, cut) : path;
  };

  /** The marquee's frame-local box and the selection it makes, as it stands. */
  const marqueeState = (s: Extract<Session, { kind: "marquee" }>) => {
    const frame = s.bp ? frameRect(s.bp) : null;
    const box = s.bp && frame ? marqueeBox(s.start, s.end, frame) : null;
    const hits =
      s.bp && box
        ? marqueeHits(
            {
              doc,
              parents,
              pageRoot,
              selection,
              boxes: boxesOf(s.bp),
              bp: s.bp,
              locked: props.locked,
            },
            box,
          )
        : [];
    return { box, selection: marqueeSelection(selection, hits, s.additive, pageRoot) };
  };
  const marqueeResult = (s: Extract<Session, { kind: "marquee" }>) => marqueeState(s).selection;

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button === 2 && !props.panning) return selectForMenu(e);
    if (e.button !== 0 || props.panning) return;
    const at = locate(e);
    if (!at) return;
    if (props.comments?.placing) {
      // The deepest layer under the pointer (the page body when on empty space).
      if (!at.bp) return;
      const nodeId = pick(at.bp, at.local).at(-1) ?? pageRoot;
      const box = boxesOf(at.bp).get(nodeId);
      if (!box) return;
      const offset = offsetIn(box, at.local);
      // Keeps the focus where the composer puts it (the click would move it to the page).
      e.preventDefault();
      props.comments.onPlace({ nodeId, breakpoint: at.bp, ...offset });
      return;
    }
    const startMarquee = (bp: BreakpointId | null, click: string[]) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      const w = screenToWorld(camera, at.screen);
      setSession({
        kind: "marquee",
        start: w,
        end: w,
        screenStart: at.screen,
        moved: false,
        bp,
        additive: e.shiftKey,
        click,
      });
    };
    if (!at.bp) return startMarquee(null, e.shiftKey ? selection : []);
    const path = pick(at.bp, at.local);
    const target = clickTarget(path, parents, selection.at(-1) ?? null, e.ctrlKey || e.metaKey);
    if (at.bp !== editing) props.onEditingChange(at.bp);
    // The page body, or the container of the selection: its background starts a marquee.
    const level = selectionLevel(parents, pageRoot, selection);
    if (!target || target === pageRoot || (target === level && selection.length > 0)) {
      const toggled = target && selection.includes(target);
      const click = !target
        ? []
        : e.shiftKey
          ? toggled
            ? selection.filter((s) => s !== target)
            : [...selection, target]
          : toggled
            ? selection
            : [target];
      return startMarquee(at.bp, click);
    }
    if (e.shiftKey) {
      props.onSelectionChange(
        selection.includes(target) ? selection.filter((s) => s !== target) : [...selection, target],
      );
      return;
    }
    const ids = selection.includes(target) ? selection : [target];
    if (!selection.includes(target)) props.onSelectionChange(ids);
    e.currentTarget.setPointerCapture(e.pointerId);
    setSession({ kind: "press", start: at.screen, bp: at.bp, world: at.local, ids });
  };

  /**
   * Right-click selects what's under the pointer, so the context menu acts on it. A layer that's
   * already selected keeps the whole selection (to act on several at once); empty space clears it.
   */
  const selectForMenu = (e: React.PointerEvent) => {
    const at = locate(e);
    if (!at) return;
    if (!at.bp) return props.onSelectionChange([]);
    if (at.bp !== editing) props.onEditingChange(at.bp);
    const target = clickTarget(pick(at.bp, at.local), parents, selection.at(-1) ?? null, false);
    if (!target) return props.onSelectionChange([]);
    if (!selection.includes(target)) props.onSelectionChange([target]);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    setAlt(e.altKey);
    const at = locate(e);
    if (!at) return;
    if (!session && props.comments?.placing) {
      if (!at.bp) return setHover(null);
      const id = pick(at.bp, at.local).at(-1);
      setHover(id ? { bp: at.bp, id } : null);
      return;
    }
    if (!session) {
      if (!at.bp || props.panning) return setHover(null);
      const path = pick(at.bp, at.local);
      const id = clickTarget(path, parents, selection.at(-1) ?? null, e.ctrlKey || e.metaKey);
      setHover(id ? { bp: at.bp, id } : null);
      return;
    }
    if (session.kind === "focal") {
      const focal = focalFromPoint(session.screen, at.screen);
      previewFocal(session.id, focal);
      setSession({ ...session, focal });
      return;
    }
    if (session.kind === "marquee") {
      const end = screenToWorld(camera, at.screen);
      const moved =
        session.moved ||
        Math.hypot(at.screen.x - session.screenStart.x, at.screen.y - session.screenStart.y) >=
          DRAG_START;
      const box = rectFromPoints(session.start, end);
      const bp = session.bp ?? frames.find((f) => rectsTouch(f.rect, box))?.breakpoint ?? null;
      setSession({ ...session, end, moved, bp });
      return;
    }
    if (session.kind === "press") {
      if (Math.hypot(at.screen.x - session.start.x, at.screen.y - session.start.y) < DRAG_START)
        return;
      const ids = session.ids.filter((id) => id !== pageRoot);
      const frame = frameRect(session.bp);
      if (ids.length === 0 || !frame) return;
      const ctx: DragContext = {
        doc,
        bp: session.bp,
        pageRoot,
        parents,
        boxes: boxesOf(session.bp),
        flow: (id) => measured.get(session.bp)?.flows.get(id) ?? "column",
        ids: orderInDocument(ids, parents, doc),
        start: session.world,
        snap: SNAP_PX / camera.zoom,
      };
      const w = screenToWorld(camera, at.screen);
      setSession({
        kind: "drag",
        ctx,
        preview: dragPreview(ctx, { x: w.x - frame.x, y: w.y - frame.y }),
        frame,
      });
      return;
    }
    if (session.kind === "drag") {
      const f = session.frame;
      const w = screenToWorld(camera, at.screen);
      setSession({ ...session, preview: dragPreview(session.ctx, { x: w.x - f.x, y: w.y - f.y }) });
      return;
    }
    const dx = (at.screen.x - session.start.x) / camera.zoom;
    const dy = (at.screen.y - session.start.y) / camera.zoom;
    const { rect, guides, spacing } = resizePreview(session.ctx, dx, dy, e.shiftKey);
    const ops = resizeEndOps(session.ctx, rect);
    props.preview(ops.length ? ops : null);
    setSession({ ...session, rect, guides, spacing });
  };

  const onPointerUp = () => {
    const s = session;
    setSession(null);
    if (!s || s.kind === "press") return;
    if (s.kind === "focal") {
      const moved = s.focal.x !== s.start.x || s.focal.y !== s.start.y;
      // The preview stays until the compiled CSS with the new point arrives.
      if (moved && !props.apply(focalOps(s.id, editing, s.focal))) focalPreview.current = s.id;
      else previewFocal(s.id, null);
      return;
    }
    if (s.kind === "marquee") {
      if (!s.moved) return props.onSelectionChange(s.click);
      if (s.bp && s.bp !== editing) props.onEditingChange(s.bp);
      return props.onSelectionChange(marqueeResult(s));
    }
    // One gesture, one transaction.
    const ops = s.kind === "drag" ? dragOps(s.ctx, s.preview) : resizeEndOps(s.ctx, s.rect);
    if (ops.length) props.apply(ops);
    else props.preview(null);
  };

  /** An asset from the Assets panel or files from the OS: both go through `imageDrop`. */
  const dropAt = (e: React.DragEvent) => {
    const types = [...e.dataTransfer.types];
    if (!props.imageDrop || !(types.includes(ASSET_DRAG_TYPE) || types.includes("Files")))
      return null;
    e.preventDefault();
    const at = locate(e);
    const drop = at?.bp
      ? insertDropAt(
          {
            doc,
            bp: at.bp,
            pageRoot,
            parents,
            boxes: boxesOf(at.bp),
            flow: (id) => measured.get(at.bp as BreakpointId)?.flows.get(id) ?? "column",
            locked: props.locked,
          },
          at.local,
        )
      : ({ kind: "none" } as const);
    e.dataTransfer.dropEffect = drop.kind === "none" ? "none" : "copy";
    return at?.bp && drop.kind !== "none" ? { bp: at.bp as BreakpointId, drop } : null;
  };
  const onDragOver = (e: React.DragEvent) => setDropping(dropAt(e));
  const onDrop = (e: React.DragEvent) => {
    const d = dropAt(e);
    setDropping(null);
    if (!d) return;
    if (d.bp !== editing) props.onEditingChange(d.bp);
    props.imageDrop?.onDrop(d.drop, d.bp, e.dataTransfer);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const at = locate(e);
    if (!at?.bp || props.textEdit) return;
    const path = pick(at.bp, at.local);
    const next = drillTarget(path, selection.at(-1) ?? null);
    if (next) return props.onSelectionChange([next]);
    // Nothing deeper: a selected text layer (or a text layer of a selected instance) is edited.
    const selected = selection.length === 1 ? (selection[0] as string) : null;
    if (!props.onTextEdit || !selected) return;
    const instance =
      doc.nodes[selected]?.type === "instance"
        ? textElement(world, at.bp, { kind: "node", nodeId: selected })
        : null;
    const layerId = instance ? instanceLayerAt(instance, e.clientX, e.clientY) : null;
    const target = textTargetAt(doc, selected, path, layerId);
    if (!target) return;
    const el = textElement(world, at.bp, target);
    props.onTextEdit(target, at.bp, el ? caretAt(el, layer.current, e.clientX, e.clientY) : null);
  };

  /**
   * Shows a dragged focal point on the rendered image before it is applied (an inline
   * `object-position` the next render no longer needs); null removes it.
   */
  const previewFocal = (id: string, focal: Focal | null) => {
    const el = world?.querySelector(
      `[data-zc-frame="${editing}"] [data-zc-node="${CSS.escape(id)}"]`,
    );
    const img = el instanceof HTMLImageElement ? el : el?.querySelector("img");
    if (img) img.style.objectPosition = focal ? `${focal.x}% ${focal.y}%` : "";
  };

  const focalPreview = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new compiled output is the trigger.
  useLayoutEffect(() => {
    const id = focalPreview.current;
    focalPreview.current = null;
    if (id) previewFocal(id, null);
  }, [props.renderKey, output]);

  const startFocal = (id: string, screen: Rect, focal: Focal, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    layer.current?.setPointerCapture(e.pointerId);
    setSession({ kind: "focal", id, screen, start: focal, focal });
  };

  const startResize = (handle: Handle, e: React.PointerEvent) => {
    const id = selection[0];
    const boxes = boxesOf(editing);
    const box = id ? boxes.get(id) : undefined;
    const parentId = id ? parents.get(id) : undefined;
    const parent = parentId ? boxes.get(parentId) : undefined;
    const frame = frameRect(editing);
    if (!id || !box || !parent || !parentId || !frame || e.button !== 0) return;
    e.stopPropagation();
    layer.current?.setPointerCapture(e.pointerId);
    const siblings = ((doc.nodes[parentId] as { children?: string[] }).children ?? [])
      .filter((s) => s !== id)
      .flatMap((s) => (boxes.get(s) ? [boxes.get(s) as Rect] : []));
    const box0 = layer.current?.getBoundingClientRect();
    setSession({
      kind: "resize",
      ctx: {
        doc,
        bp: editing,
        id,
        handle,
        start: box,
        parent,
        siblings,
        snap: SNAP_PX / camera.zoom,
      },
      start: { x: e.clientX - (box0?.left ?? 0), y: e.clientY - (box0?.top ?? 0) },
      rect: box,
      guides: [],
      spacing: [],
      frame,
    });
  };

  // Keyboard: Escape selects the parent, Delete removes the selection.
  // Alt shows measurements; Escape and Delete are commands in the registry.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => setAlt(e.altKey);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
    };
  }, []);

  // ——— Drawing ———
  const overlays: ReactNode[] = [];
  // Column guides: equal columns between the side margins, per breakpoint.
  for (const f of frames) {
    const g = props.guides?.[f.breakpoint];
    if (!g?.visible || g.columns < 1) continue;
    const inner = f.rect.width - 2 * g.margin;
    const col = (inner - g.gutter * (g.columns - 1)) / g.columns;
    if (col <= 0) continue;
    for (let i = 0; i < g.columns; i++) {
      const r = toScreen(f.breakpoint, {
        x: g.margin + i * (col + g.gutter),
        y: 0,
        width: col,
        height: f.rect.height,
      });
      if (r)
        overlays.push(
          <div
            key={`col-${f.breakpoint}-${i}`}
            data-testid="column-guide"
            className="pointer-events-none absolute bg-red-500/8"
            style={{ left: r.x, top: r.y, width: r.width, height: r.height }}
          />,
        );
    }
  }
  const outline = (key: string, r: Rect | null, className: string, testId?: string) =>
    r
      ? overlays.push(
          <div
            key={key}
            data-testid={testId}
            className={cn("pointer-events-none absolute", className)}
            style={{ left: r.x, top: r.y, width: r.width, height: r.height }}
          />,
        )
      : null;

  const editingBoxes = boxesOf(editing);
  const resizing = session?.kind === "resize" ? session : null;
  const dragging = session?.kind === "drag" ? session : null;
  const marquee = session?.kind === "marquee" && session.moved ? session : null;
  // While a box is drawn, the outlines show the selection it will make.
  const marqueeNow = marquee ? marqueeState(marquee) : null;
  const shown = marqueeNow?.selection ?? selection;

  const editingText = Boolean(props.textEdit);
  if (hover && !selection.includes(hover.id) && !session && !editingText) {
    const b = boxesOf(hover.bp).get(hover.id);
    if (b) outline("hover", toScreen(hover.bp, b), "outline outline-1 outline-[#0d99ff]");
  }
  for (const id of shown) {
    for (const f of frames) {
      const b = boxesOf(f.breakpoint).get(id);
      if (!b) continue;
      const active = f.breakpoint === editing;
      outline(
        `sel-${f.breakpoint}-${id}`,
        toScreen(f.breakpoint, b),
        active ? "outline-2 outline outline-[#0d99ff]" : "outline outline-1 outline-[#0d99ff]/40",
        active ? "selection-outline" : undefined,
      );
    }
  }
  const single = selection.length === 1 && selection[0] !== pageRoot ? selection[0] : null;
  // Also while resizing: the box is the layer as drawn, which can differ from the pointer's
  // (a centered layer grows on both sides, a limit stops it).
  const singleBox = single ? editingBoxes.get(single) : undefined;
  const singleScreen = singleBox ? toScreen(editing, singleBox) : null;
  if (singleScreen && !dragging && !marquee && !editingText) {
    for (const h of HANDLES) {
      const x =
        singleScreen.x +
        (h.includes("w") ? 0 : h.includes("e") ? singleScreen.width : singleScreen.width / 2);
      const y =
        singleScreen.y +
        (h.includes("n") ? 0 : h.includes("s") ? singleScreen.height : singleScreen.height / 2);
      overlays.push(
        <div
          key={`h-${h}`}
          data-handle={h}
          aria-hidden
          onPointerDown={(e) => startResize(h, e)}
          className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-[1px] border border-[#0d99ff] bg-white"
          style={{ left: x, top: y, cursor: `${h}-resize` }}
        />,
      );
    }
    // The size pill would sit on top of the bottom distance while measuring.
    if (!alt)
      overlays.push(
        <div
          key="size"
          data-testid="selection-size"
          className="pointer-events-none absolute -translate-x-1/2 rounded-[3px] bg-[#0d99ff] px-1 py-px font-mono text-[10px] leading-4 text-white tabular-nums"
          style={{
            left: singleScreen.x + singleScreen.width / 2,
            top: singleScreen.y + singleScreen.height + 6,
          }}
        >
          {Math.round(singleBox?.width ?? 0)} × {Math.round(singleBox?.height ?? 0)}
        </div>,
      );
  }

  // A cropped image's focal point (P4B-10): drag it to choose what the crop keeps in view.
  const focusing = session?.kind === "focal" ? session : null;
  const singleNode = single ? doc.nodes[single] : undefined;
  const focal = focusing?.focal ?? (singleNode ? focalAt(doc, singleNode, editing) : null);
  if (single && singleScreen && focal && !dragging && !marquee && !resizing) {
    const screen = singleScreen;
    overlays.push(
      <div
        key="focal"
        data-testid="focal-marker"
        data-focal={`${focal.x},${focal.y}`}
        aria-hidden
        title={`Focal point ${focal.x}%, ${focal.y}%`}
        onPointerDown={(e) => startFocal(single, screen, focal, e)}
        className="absolute grid size-6 -translate-x-1/2 -translate-y-1/2 cursor-move place-items-center"
        style={{
          left: screen.x + (screen.width * focal.x) / 100,
          top: screen.y + (screen.height * focal.y) / 100,
        }}
      >
        <span className="size-3 rounded-full border-2 border-white bg-[#0d99ff] shadow-[0_0_0_1px_rgb(0_0_0/0.2),0_1px_3px_rgb(0_0_0/0.3)]" />
      </div>,
    );
  }

  const guides: Guide[] =
    resizing?.guides ?? (dragging?.preview.kind === "absolute" ? dragging.preview.guides : []);
  const guideFrame = resizing ? editing : (dragging?.ctx.bp ?? editing);
  for (const [i, g] of guides.entries()) {
    const r =
      g.axis === "x"
        ? toScreen(guideFrame, { x: g.at, y: g.from, width: 0, height: g.to - g.from })
        : toScreen(guideFrame, { x: g.from, y: g.at, width: g.to - g.from, height: 0 });
    if (r)
      overlays.push(
        <div
          key={`g-${i}`}
          data-testid="snap-guide"
          className="pointer-events-none absolute bg-[#f24822]"
          style={{
            left: r.x,
            top: r.y,
            width: Math.max(1, r.width),
            height: Math.max(1, r.height),
          }}
        />,
      );
  }

  // Equal spacing (P4B-8): each matching gap, with end caps and its size.
  const spacing: Spacing[] =
    resizing?.spacing ?? (dragging?.preview.kind === "absolute" ? dragging.preview.spacing : []);
  for (const [i, sp] of spacing.entries()) {
    const r =
      sp.axis === "x"
        ? toScreen(guideFrame, { x: sp.from, y: sp.at, width: sp.to - sp.from, height: 0 })
        : toScreen(guideFrame, { x: sp.at, y: sp.from, width: 0, height: sp.to - sp.from });
    if (r) overlays.push(spacingMarker(i, sp, r));
  }

  if (marquee) {
    const box = marqueeNow?.box;
    outline(
      "marquee",
      marquee.bp && box
        ? toScreen(marquee.bp, box)
        : worldRectToScreen(camera, rectFromPoints(marquee.start, marquee.end)),
      "rounded-[1px] border border-[#0d99ff] bg-[#0d99ff]/10",
      "marquee",
    );
  }

  if (dragging) {
    const p = dragging.preview;
    const bp = dragging.ctx.bp;
    if (p.kind === "flow") {
      outline(
        "ghost",
        toScreen(bp, p.ghost),
        "outline outline-1 outline-dashed outline-[#0d99ff] bg-[#0d99ff]/5",
      );
      overlays.push(dropIndicator(p.line, (r) => toScreen(bp, r)));
      const target = boxesOf(bp).get(p.parentId);
      if (target)
        outline("drop-target", toScreen(bp, target), "outline outline-1 outline-[#0d99ff]");
    } else if (p.kind === "absolute") {
      for (const m of p.moves)
        outline(
          `mv-${m.id}`,
          toScreen(bp, m.rect),
          "outline outline-1 outline-[#0d99ff] bg-[#0d99ff]/5",
        );
    }
  }

  if (dropping) {
    const { bp, drop } = dropping;
    const target = boxesOf(bp).get(drop.parentId);
    if (target) outline("drop-target", toScreen(bp, target), "outline outline-1 outline-[#0d99ff]");
    if (drop.kind === "flow") overlays.push(dropIndicator(drop.line, (r) => toScreen(bp, r)));
    else if (drop.kind === "absolute" && target && props.imageDrop) {
      const { width, height } = props.imageDrop.size;
      outline(
        "drop-ghost",
        toScreen(bp, {
          x: target.x + drop.point.x - width / 2,
          y: target.y + drop.point.y - height / 2,
          width,
          height,
        }),
        "outline outline-1 outline-dashed outline-[#0d99ff] bg-[#0d99ff]/5",
      );
    }
  }

  // Alt: distances from the selection to the hovered layer (or its parent).
  if (alt && single && singleBox && !session) {
    const other =
      hover && hover.id !== single && hover.bp === editing ? hover.id : parents.get(single);
    const ob = other ? editingBoxes.get(other) : undefined;
    if (ob) {
      if (other && other !== parents.get(single))
        outline("m-other", toScreen(editing, ob), "outline outline-1 outline-[#f24822]");
      for (const [i, m] of measureBetween(singleBox, ob).entries())
        overlays.push(measureLine(i, m, (r) => toScreen(editing, r)));
    }
  }

  for (const pin of props.comments?.pins ?? []) {
    const bp = frames.some((f) => f.breakpoint === pin.breakpoint) ? pin.breakpoint : "desktop";
    const b = boxesOf(bp).get(pin.nodeId);
    const r = b ? toScreen(bp, b) : null;
    if (!r) continue;
    const p = pinPoint(r, pin);
    overlays.push(
      <button
        key={`pin-${pin.id}`}
        type="button"
        data-testid="comment-pin"
        data-thread={pin.id}
        aria-label={`Comment ${pin.number}`}
        aria-pressed={pin.active}
        // The pin's tail sits on the point; the pin never starts a canvas gesture.
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => props.comments?.onOpen(pin.id)}
        className={cn(
          "absolute z-10 grid size-6 -translate-y-full place-items-center rounded-full rounded-bl-none border-2 border-white text-[11px] font-semibold text-white tabular-nums shadow-md transition-transform duration-150 ease-out hover:scale-110 focus-visible:outline-2 focus-visible:outline-[#0d99ff]",
          pin.resolved ? "bg-zinc-400" : "bg-amber-500",
          pin.active && "scale-110 ring-2 ring-amber-300",
        )}
        style={{ left: p.x, top: p.y }}
      >
        {pin.number || "+"}
      </button>,
    );
  }

  return (
    <div
      ref={layer}
      data-testid="selection-layer"
      // The canvas is a pointer surface; keyboard users select through the Layers panel.
      role="application"
      aria-label="Design canvas"
      className={cn(
        "absolute inset-0",
        props.panning && "pointer-events-none",
        props.comments?.placing && "cursor-crosshair",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        setSession(null);
        props.preview(null);
      }}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={onDoubleClick}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(null);
      }}
      onDrop={onDrop}
    >
      {overlays}
      {props.textEdit ? (
        <InlineTextEditor
          edit={props.textEdit.edit}
          world={world}
          layer={layer.current}
          onDraft={props.textEdit.onDraft}
          onDone={props.textEdit.onDone}
        />
      ) : null}
    </div>
  );
}

/** The blue insertion line of an auto-layout drop (layer drags and image drops). */
function dropIndicator(
  line: { x1: number; y1: number; x2: number; y2: number },
  toScreen: (r: Rect) => Rect | null,
): ReactNode {
  const { x1, y1, x2, y2 } = line;
  const r = toScreen({
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  });
  if (!r) return null;
  return (
    <div
      key="drop"
      data-testid="drop-indicator"
      className="pointer-events-none absolute bg-[#0d99ff]"
      style={{
        left: r.x - (r.width ? 0 : 1),
        top: r.y - (r.height ? 0 : 1),
        width: Math.max(2, r.width),
        height: Math.max(2, r.height),
      }}
    />
  );
}

function measureLine(i: number, m: Measure, toScreen: (r: Rect) => Rect | null): ReactNode {
  const r = toScreen({
    x: Math.min(m.x1, m.x2),
    y: Math.min(m.y1, m.y2),
    width: Math.abs(m.x2 - m.x1),
    height: Math.abs(m.y2 - m.y1),
  });
  if (!r) return null;
  return (
    <div
      key={`m-${i}`}
      className="pointer-events-none absolute"
      style={{ left: r.x, top: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) }}
    >
      <div className="absolute inset-0 bg-[#f24822]" />
      <span
        data-testid="measure-label"
        className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-[#f24822] px-1 font-mono text-[10px] leading-4 text-white tabular-nums"
      >
        {Math.round(m.distance)}
      </span>
    </div>
  );
}

/** End-cap length on screen for spacing markers. */
const CAP_PX = 8;

/** One equal gap: a line across the gap, caps at both ends and the gap in pixels. */
function spacingMarker(i: number, sp: Spacing, r: Rect): ReactNode {
  const across = sp.axis === "x";
  const cap = across
    ? "absolute top-1/2 h-2 w-px -translate-y-1/2 bg-[#f24822]"
    : "absolute left-1/2 h-px w-2 -translate-x-1/2 bg-[#f24822]";
  return (
    <div
      key={`sp-${i}`}
      data-testid="spacing-marker"
      data-gap={Math.round(sp.gap)}
      className="pointer-events-none absolute"
      style={{
        left: across ? r.x : r.x - CAP_PX / 2,
        top: across ? r.y - CAP_PX / 2 : r.y,
        width: across ? Math.max(1, r.width) : CAP_PX,
        height: across ? CAP_PX : Math.max(1, r.height),
      }}
    >
      <div
        className={
          across
            ? "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-[#f24822]"
            : "absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[#f24822]"
        }
      />
      <div className={cap} style={across ? { left: 0 } : { top: 0 }} />
      <div className={cap} style={across ? { right: 0 } : { bottom: 0 }} />
      <span
        data-testid="spacing-label"
        className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-[#f24822] px-1 font-mono text-[10px] leading-4 text-white tabular-nums"
      >
        {Math.round(sp.gap)}
      </span>
    </div>
  );
}

/** Sorts ids into document (tree) order so a multi-layer move keeps their order. */
function orderInDocument(
  ids: string[],
  parents: Map<string, string>,
  doc: ProjectDocument,
): string[] {
  const order = new Map<string, number>();
  let i = 0;
  const walk = (id: string) => {
    order.set(id, i++);
    const n = doc.nodes[id];
    if (n && (n.type === "frame" || n.type === "link")) for (const c of n.children) walk(c);
  };
  const roots = new Set<string>();
  for (const id of ids) {
    let top = id;
    while (parents.get(top)) top = parents.get(top) as string;
    roots.add(top);
  }
  for (const r of roots) walk(r);
  return [...ids].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}
