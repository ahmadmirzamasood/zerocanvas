"use client";

import {
  type Asset,
  type BreakpointId,
  type EmbedNode,
  newId,
  type ProjectDocument,
} from "@zerocanvas/model";
import { diffOps, type Op } from "@zerocanvas/ops";
import type { CommentAnchor, RevisionView } from "@zerocanvas/protocol";
import { fontFamilies, RenderedFrame } from "@zerocanvas/renderer";
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ASSET_DRAG_TYPE, dropInsertOps, FILE_DROP_SIZE, type InsertDrop } from "./asset-drop.ts";
import { imageNodeFor } from "./assets.ts";
import { AssetsPanel } from "./assets-panel.tsx";
import { Canvas, type CanvasApi } from "./canvas.tsx";
import {
  CommandContextMenu,
  CommandPalette,
  ShortcutSheet,
  useCommandKeys,
} from "./command-ui.tsx";
import { pinBreakpoint, pinNumbers, resolveAnchor } from "./comments.ts";
import { CommentsPanel } from "./comments-panel.tsx";
import {
  createComponentOps,
  defaultVariantKey,
  deleteComponentOps,
  mainComponentView,
  newInstance,
  renameComponentOps,
  routeToVariant,
  variantKey,
} from "./components.ts";
import { ComponentsPanel } from "./components-panel.tsx";
import { draftDocument } from "./draft.ts";
import { editorCommands, ungroupNow } from "./editor-commands.ts";
import { embedFrameUrl } from "./embeds.ts";
import { useGuides } from "./guides.ts";
import { compareDocuments } from "./history.ts";
import { type CompareState, formatWhen, HistoryPanel, type VersionRef } from "./history-panel.tsx";
import type { EditorHost } from "./host.ts";
import { targetText, textEditOps, withDraftText } from "./inline-text.ts";
import { drawnDraft, type TextEdit } from "./inline-text-editor.tsx";
import { createNodes, type InsertTool, insertOps, insertTarget } from "./insert.ts";
import { InsertToolbar } from "./insert-toolbar.tsx";
import type { ComponentActions } from "./inspector/component-sections.tsx";
import { Inspector } from "./inspector/inspector.tsx";
import { LayersPanel, useLocks } from "./layers-panel.tsx";
import { Live, LiveEffect, LivePaint } from "./live.tsx";
import { measureLayer } from "./measure-dom.ts";
import { createNudgeBurst } from "./nudge.ts";
import { PagesPanel } from "./pages-panel.tsx";
import {
  AgentsPanel,
  ComingSoon,
  LeftPanel,
  type LeftTab,
  RightPanel,
  type RightTab,
} from "./panels.tsx";
import { PreviewOverlay } from "./preview.tsx";
import { type CommentPin, SelectionLayer } from "./selection-layer.tsx";
import { shareDoc } from "./share-doc.ts";
import { ownerOf, parentMap } from "./tree.ts";
import { useComments } from "./use-comments.ts";
import { useHistory } from "./use-history.ts";
import { VariableEditing, VariablesPanel } from "./variables-panel.tsx";

const EMPTY_CLASSES: ReadonlyMap<string, string> = new Map();

// CodeMirror and its languages load only when Code View opens (editor bundle budget, §12).
const CodeView = lazy(() => import("@zerocanvas/codeview").then((m) => ({ default: m.CodeView })));

import { createLivePlay, play } from "./play.ts";
import { PublishDialog } from "./publish-dialog.tsx";
import { type EditorView, TopBar } from "./top-bar.tsx";
import { markTourSeen, tourSeen } from "./tour.ts";
import { EditorTour } from "./tour-ui.tsx";
import { UngroupDialog, type UngroupRequest } from "./ungroup-dialog.tsx";
import { useClipboard } from "./use-clipboard.ts";
import { useCompiled } from "./use-compiled.ts";

export type DesignEditorProps = {
  host: EditorHost;
  backHref: string;
  /** The app's link component (next/link), so the editor stays framework-neutral. */
  Link: ComponentType<{ href: string; className?: string; children: ReactNode }>;
};

const READ_ONLY = {
  message:
    "You're looking at an old version. Restore it, or go back to the current version to edit.",
};
const noop = () => {};

export function DesignEditor({ host: liveHost, backHref, Link }: DesignEditorProps) {
  /** A revision shown instead of the live document (History preview, P8-2): read-only. */
  const [viewing, setViewing] = useState<{ revision: RevisionView; doc: ProjectDocument } | null>(
    null,
  );
  const planLock = liveHost.readOnly ?? null;
  const host = useMemo<EditorHost>(
    () =>
      viewing || planLock
        ? {
            ...liveHost,
            doc: viewing ? viewing.doc : liveHost.doc,
            apply: () =>
              viewing ? READ_ONLY : { message: planLock?.message ?? READ_ONLY.message },
            undo: noop,
            redo: noop,
            sync: { ...liveHost.sync, canUndo: false, canRedo: false },
          }
        : liveHost,
    [liveHost, viewing, planLock],
  );
  // Unchanged layers keep their identity between versions, so memoized rows skip them and an
  // identical version (the room confirming our own change) doesn't recompile.
  const sharedDoc = useRef<ProjectDocument | null>(null);
  const realDoc = useMemo(() => {
    sharedDoc.current = shareDoc(sharedDoc.current, host.doc);
    return sharedDoc.current;
  }, [host.doc]);
  /** The main component being edited on the canvas, and the variant shown. */
  const [editingMain, setEditingMain] = useState<{
    componentId: string;
    variantKey: string;
  } | null>(null);
  const [componentError, setComponentError] = useState<string | null>(null);
  const main = realDoc && editingMain ? realDoc.components[editingMain.componentId] : undefined;
  // A variant key that no longer exists (its values changed) falls back to the default.
  const mainKey = main
    ? variantKey(
        main,
        Object.fromEntries(
          (editingMain?.variantKey ?? "")
            .split(",")
            .map((p) => p.split("=") as [string, string])
            .filter(([k, v]) =>
              main.variantProps.some((vp) => vp.name === k && vp.values.includes(v)),
            ),
        ),
      )
    : "";
  const mainId = main?.id ?? null;
  const viewDoc = useMemo(
    () => (realDoc && mainId ? mainComponentView(realDoc, mainId, mainKey) : null),
    [realDoc, mainId, mainKey],
  );
  /**
   * A change still being made (`draft.ts`): drawn on the canvas, not in the document yet. It can
   * be a new one every frame, so it isn't state: the editor renders when a draft starts and
   * ends, and what draws the canvas follows it through `live` (`live.tsx`).
   */
  const draftOps = useRef<Op[] | null>(null);
  const [drafting, setDrafting] = useState(false);
  const endDraft = useCallback(() => {
    draftOps.current = null;
    setDrafting(false);
  }, []);
  /** The layers a draft last changed. Kept afterwards, so finishing one redraws nothing else. */
  const [liveLayers, setLiveLayers] = useState<string>("");
  const ownSheet = useMemo(() => new Set(liveLayers.split(" ")), [liveLayers]);
  /** What the canvas and panels show: the page, or the main component being edited. */
  const doc = viewDoc ?? realDoc;
  /** Style edits while a variant is edited become that variant's overrides. */
  const route = useCallback(
    (ops: Op[]) => (realDoc && mainId ? routeToVariant(realDoc, mainId, mainKey, ops) : ops),
    [realDoc, mainId, mainKey],
  );
  const livePlay = useMemo(
    () => createLivePlay((from, id, animations) => play(document, from, [id], animations)),
    [],
  );
  const apply = useCallback(
    (ops: Op[], options?: { group?: string }) => {
      endDraft();
      const failure = host.apply(route(ops), options);
      livePlay.saved(failure ? [] : ops);
      return failure;
    },
    [host, route, livePlay, endDraft],
  );
  const nudgeBurst = useMemo(() => createNudgeBurst(), []);
  const [pageId, setPageId] = useState<string | null>(null);
  const [view, setView] = useState<EditorView>("design");
  const [breakpoint, setBreakpoint] = useState<BreakpointId>("desktop");
  const [leftTab, setLeftTab] = useState<LeftTab>("layers");
  // A `?comment=` link (notification email) opens that thread.
  const [rightTab, setRightTab] = useState<RightTab>(
    host.comments?.initialThreadId ? "comments" : "inspect",
  );
  /** Selected layer ids; the last one is the focus (P4-6 adds pointer selection). */
  const [selection, setSelection] = useState<string[]>([]);
  /** Column guides per breakpoint: a design aid, not part of the site. */
  const [guides, setGuides] = useGuides(realDoc?.id);
  // Web fonts the design uses, loaded through the app's proxy so the canvas matches the site.
  const families = useMemo(() => (realDoc ? fontFamilies(realDoc) : []), [realDoc]);

  // Follow the document: keep the active page if it still exists, otherwise show the first.
  const activePageId =
    doc && pageId && doc.pages.some((p) => p.id === pageId) ? pageId : (doc?.pages[0]?.id ?? null);
  const activeBreakpoint = doc?.breakpoints[breakpoint] ? breakpoint : "desktop";

  const page = doc?.pages.find((p) => p.id === activePageId);
  // The project compiles once and feeds Code View, Preview and (normally) the canvas; while a
  // main component is edited, the canvas shows its view document, compiled on its own channel.
  // A draft changes only the compiled styles, so the canvas keeps drawing `doc`'s layers.
  const project = useCompiled(realDoc, "project", drafting && !viewDoc);
  const mainView = useCompiled(viewDoc, "main-component", drafting);
  const { state: compiled, live, others, draw } = viewDoc ? mainView : project;
  const projectCompiled = project.state;
  const drawDraft = useCallback(() => {
    if (!realDoc || !draftOps.current) return;
    const draft = draftDocument(realDoc, draftOps.current);
    const shown = mainId ? mainComponentView(draft, mainId, mainKey) : draft;
    if (shown) draw(shown);
  }, [realDoc, mainId, mainKey, draw]);
  // Someone else changed the document meanwhile: the draft goes on top of that.
  useEffect(drawDraft, [drawDraft]);
  /** Shows ops on the canvas without applying them; null goes back to the document. */
  const readOnly = Boolean(viewing || planLock);
  const preview = useCallback(
    (ops: Op[] | null) => {
      livePlay.preview(readOnly ? null : ops);
      if (!ops || readOnly) return endDraft();
      draftOps.current = route(ops);
      setDrafting(true);
      setLiveLayers(ops.flatMap((op) => ("nodeId" in op ? [op.nodeId] : [])).join(" "));
      drawDraft();
    },
    [route, readOnly, livePlay, endDraft, drawDraft],
  );
  const locks = useLocks(doc?.id);
  // Layers removed by undo or by someone else drop out of the selection.
  const liveSelection = useMemo(
    () => (doc ? selection.filter((id) => doc.nodes[id]) : []),
    [doc, selection],
  );
  const output = compiled.status === "loading" ? null : compiled.output;
  // A draft belongs to one selection: it can't outlive the field or handle that made it.
  const draftOwner = `${activePageId}:${mainId}:${activeBreakpoint}:${liveSelection.join()}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the owner is the trigger, not an input.
  useEffect(endDraft, [draftOwner]);
  /** Text edited in place on the canvas (P4B-7); the frames draw its draft until it commits. */
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  const canvasDoc = useMemo(
    () => (doc && textEdit ? withDraftText(doc, textEdit.target, drawnDraft(textEdit.draft)) : doc),
    [doc, textEdit],
  );
  // The layer went away (undo elsewhere, a collaborator, another page): stop editing it.
  useEffect(() => {
    if (textEdit && (!doc || targetText(doc, textEdit.target) === null)) setTextEdit(null);
  }, [doc, textEdit]);
  // Stable for the command list; reads the latest document, output and selection.
  const playLatest = useRef(() => {});
  playLatest.current = () => {
    if (doc && output) play(document, doc, liveSelection, output.animations ?? {});
  };
  const playAnimation = useCallback(() => playLatest.current(), []);
  // Images on the canvas load from the app (authorized); one URL per asset and width bucket.
  const assetHost = host.assets;
  // Embeds render only in sandboxed frames on the usercontent origin (SECURITY T3); with no
  // such origin configured they are placeholders, never markup on the app origin.
  const embedOrigin = host.preview?.origin ?? null;
  const treeOptions = useMemo(
    () => ({
      assetUrl: (id: string) => {
        const a = doc?.assets[id];
        return a && assetHost ? assetHost.url(a, Math.min(a.width, 1920)) : null;
      },
      embedUrl: (source: EmbedNode["source"]) =>
        embedOrigin ? embedFrameUrl(embedOrigin, source) : null,
    }),
    [doc, assetHost, embedOrigin],
  );

  const insert = useCallback(
    (tool: InsertTool) => {
      if (!doc || !page) return;
      const nodes = createNodes(tool);
      const target = insertTarget(doc, main?.root ?? page.root, liveSelection.at(-1) ?? null, tool);
      const failure = apply(insertOps(nodes, target));
      if (!failure && nodes[0]) setSelection([nodes[0].id]);
    },
    [doc, page, liveSelection, apply, main],
  );

  /** An asset being dragged from the Assets panel (its size shapes the drop ghost). */
  const [draggedAsset, setDraggedAsset] = useState<Asset | null>(null);
  const [dropError, setDropError] = useState<string | null>(null);
  /**
   * An asset or image files dropped on the canvas (P4B-3). Files upload first (sniffing, the
   * SVG sanitizer and plan limits run server-side); each lands as one transaction with its
   * asset, so a refused file inserts nothing.
   */
  const dropImage = useCallback(
    async (drop: InsertDrop, bp: BreakpointId, data: DataTransfer) => {
      setDraggedAsset(null);
      setDropError(null);
      const assetId = data.getData(ASSET_DRAG_TYPE);
      const files = [...data.files];
      const placed: string[] = [];
      const place = (asset: Asset, extra: Op[], i: number) => {
        const node = imageNodeFor(asset, newId());
        // Several files go in one after another (flow) or offset down and right (Free).
        const at: InsertDrop =
          drop.kind === "flow"
            ? { ...drop, index: drop.index + i }
            : drop.kind === "absolute"
              ? {
                  ...drop,
                  index: drop.index + i,
                  point: { x: drop.point.x + i * 24, y: drop.point.y + i * 24 },
                }
              : drop;
        const failure = apply([...extra, ...dropInsertOps(at, node, bp)]);
        if (failure) setDropError(failure.message);
        else placed.push(node.id);
        return !failure;
      };
      const known = assetId ? realDoc?.assets[assetId] : undefined;
      if (known) place(known, [], 0);
      else if (files.length && host.assets) {
        let i = 0;
        for (const file of files) {
          const r = await host.assets.upload(file);
          if (!r.ok) {
            setDropError(`${file.name}: ${r.message}`);
            continue;
          }
          if (place(r.asset, [{ op: "upsertAsset", asset: r.asset }], i)) i++;
        }
      }
      if (placed.length) setSelection(placed);
    },
    [apply, realDoc, host.assets],
  );

  const canvasApi = useRef<CanvasApi | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Ungroup waiting for the user to accept losing the layer's styling (P4B-6). */
  const [ungroupRequest, setUngroupRequest] = useState<UngroupRequest | null>(null);
  const [touring, setTouring] = useState(false);
  // Read after mount: localStorage doesn't exist during the server render.
  const [seenTour, setSeenTour] = useState(true);
  useEffect(() => setSeenTour(tourSeen(window.localStorage)), []);
  const openTour = useCallback(() => {
    setView("design");
    setTouring(true);
  }, []);
  const closeTour = useCallback(() => {
    setTouring(false);
    setSeenTour(true);
    markTourSeen(window.localStorage);
  }, []);
  const [previewing, setPreviewing] = useState(host.preview?.openAt !== undefined);
  // The linked page applies to the Preview the link opened, not to later ones.
  const [previewAt, setPreviewAt] = useState(host.preview?.openAt);
  const [publishing, setPublishing] = useState(host.publish?.openAt !== undefined);
  const closePreview = useCallback(() => {
    setPreviewing(false);
    setPreviewAt(undefined);
  }, []);

  // Comments (P8-1): threads, comment mode (click to pin), the pin being written, the open thread.
  const comments = useComments(host.comments);
  const [placing, setPlacing] = useState(false);
  const [commentDraft, setCommentDraft] = useState<CommentAnchor | null>(null);
  const [activeThread, setActiveThread] = useState<string | null>(
    host.comments?.initialThreadId ?? null,
  );
  useEffect(() => {
    if (!comments.lastCreated) return;
    setActiveThread(comments.lastCreated);
    setCommentDraft(null);
  }, [comments.lastCreated]);
  const showPins = (rightTab === "comments" || placing) && !main && !viewing;

  // History (P8-2).
  const history = useHistory(liveHost.history, rightTab === "history");
  const [opening, setOpening] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [compare, setCompare] = useState<CompareState | null>(null);
  const openVersion = async (ref: VersionRef) => {
    if (ref === "current") return liveHost.doc;
    setOpening(ref);
    const r = await history.open(ref);
    setOpening(null);
    if (!r.ok) {
      setHistoryError(r.message);
      return null;
    }
    return r.doc;
  };
  const viewRevision = async (revision: RevisionView | null) => {
    setHistoryError(null);
    if (!revision) return setViewing(null);
    const doc = await openVersion(revision.id);
    if (doc) setViewing({ revision, doc });
  };
  const restore = () => {
    if (!viewing || !liveHost.doc) return;
    const ops = diffOps(liveHost.doc, viewing.doc);
    if (!ops.length) {
      setViewing(null);
      return;
    }
    // One ordinary transaction: validated, undoable, and a new revision. History is kept.
    const failure = liveHost.apply(ops, {
      label: `Restored the version from ${formatWhen(viewing.revision.createdAt)}`,
    });
    if (failure) setHistoryError(`That version couldn't be restored: ${failure.message}`);
    else {
      setHistoryError(null);
      setViewing(null);
    }
  };
  const pickCompare = async (ref: VersionRef) => {
    const prev = compare?.picks ?? [];
    const picks = prev.includes(ref)
      ? prev.filter((p) => p !== ref)
      : prev.length >= 2
        ? [ref]
        : [...prev, ref];
    setCompare({ picks, changes: null, error: null });
    if (picks.length < 2) return;
    // Older first, so the list reads "from A to B" in time order.
    const order = (r: VersionRef) =>
      r === "current"
        ? Number.POSITIVE_INFINITY
        : (history.revisions.find((x) => x.id === r)?.createdAt ?? 0);
    const [older, newer] = [...picks].sort((a, b) => order(a) - order(b)) as [
      VersionRef,
      VersionRef,
    ];
    const [a, b] = await Promise.all([openVersion(older), openVersion(newer)]);
    setCompare((c) =>
      c && c.picks.join() === picks.join()
        ? a && b
          ? { picks: [older, newer], changes: compareDocuments(a, b), error: null }
          : { ...c, error: "One of these versions couldn't be opened." }
        : c,
    );
  };
  const pins = useMemo((): CommentPin[] => {
    if (!showPins || !realDoc || !page) return [];
    const parents = parentMap(realDoc);
    const numbers = pinNumbers(comments.threads);
    const out: CommentPin[] = comments.threads.flatMap((t) => {
      if (t.resolvedAt !== null && t.id !== activeThread) return [];
      const at = resolveAnchor(realDoc, t, parents);
      if (at.status !== "attached" || at.pageId !== page.id || !at.nodeId) return [];
      return [
        {
          id: t.id,
          nodeId: at.nodeId,
          breakpoint: pinBreakpoint(realDoc, t.breakpoint),
          x: t.x,
          y: t.y,
          number: numbers.get(t.id) ?? 0,
          active: t.id === activeThread,
          resolved: t.resolvedAt !== null,
        },
      ];
    });
    if (
      commentDraft?.nodeId &&
      commentDraft.pageId === page.id &&
      realDoc.nodes[commentDraft.nodeId]
    )
      out.push({
        id: "draft",
        nodeId: commentDraft.nodeId,
        breakpoint: pinBreakpoint(realDoc, commentDraft.breakpoint),
        x: commentDraft.x,
        y: commentDraft.y,
        number: 0,
        active: true,
        resolved: false,
      });
    return out;
  }, [showPins, realDoc, page, comments.threads, activeThread, commentDraft]);
  const commentMode = useMemo(
    () => (host.comments ? { placing, setPlacing } : undefined),
    [host.comments, placing],
  );
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!clipboardNotice) return;
    const t = setTimeout(() => setClipboardNotice(null), 8000);
    return () => clearTimeout(t);
  }, [clipboardNotice]);
  const clipboard = useClipboard({
    active: view === "design" && Boolean(doc && page),
    editable: !viewing && !planLock,
    doc,
    pageRoot: main?.root ?? page?.root ?? null,
    selection: liveSelection,
    apply,
    setSelection,
    assets: host.assets,
    notify: setClipboardNotice,
  });
  const commands = useMemo(
    () =>
      editorCommands({
        doc,
        pageRoot: page?.root ?? null,
        selection: liveSelection,
        editing: activeBreakpoint,
        apply,
        undo: host.undo,
        redo: host.redo,
        canUndo: host.sync.canUndo,
        canRedo: host.sync.canRedo,
        setSelection,
        setBreakpoint,
        setView,
        setLeftTab,
        setRightTab,
        openPage: (id) => {
          setPageId(id);
          setSelection([]);
        },
        insert,
        canvas: canvasApi,
        measure: (id) => measureLayer(activeBreakpoint, id),
        openPalette: () => setPaletteOpen(true),
        openShortcuts: () => setSheetOpen(true),
        openTour,
        openPreview: host.preview ? () => setPreviewing(true) : undefined,
        openPublish: host.publish ? () => setPublishing(true) : undefined,
        playAnimation,
        comments: commentMode,
        clipboard,
        locked: locks.locked,
        setLocked: locks.set,
        nudgeBurst,
        confirmUngroup: setUngroupRequest,
      }),
    [
      doc,
      page,
      liveSelection,
      activeBreakpoint,
      host,
      insert,
      apply,
      playAnimation,
      commentMode,
      openTour,
      clipboard,
      locks.locked,
      locks.set,
      nudgeBurst,
    ],
  );
  // Every shortcut waits while text is edited on the canvas: keys belong to the text.
  useCommandKeys(commands, textEdit !== null);
  const menuTarget = liveSelection.length ? "layer" : "canvas";
  const finishTextEdit = () => {
    const edit = textEdit;
    setTextEdit(null);
    if (!edit || !doc) return;
    // One op, so one undo step. Nothing typed writes nothing (Escape cancels), even if a
    // collaborator changed the text meanwhile.
    const ops = edit.draft === edit.original ? [] : textEditOps(doc, edit.target, edit.draft);
    const failure = ops.length ? apply(ops) : null;
    if (failure) setClipboardNotice(`Couldn't change the text: ${failure.message}`);
  };

  const componentActions: ComponentActions | undefined = realDoc
    ? {
        doc: realDoc,
        create: (nodeId) => {
          if (!realDoc) return;
          const ids = { component: newId(), instance: newId() };
          const r = createComponentOps(realDoc, nodeId, ids);
          if (!r.ok) return setComponentError(r.message);
          const failure = host.apply(r.ops);
          setComponentError(failure ? failure.message : null);
          if (!failure) setSelection([ids.instance]);
        },
        editMain: (id) => {
          const c = realDoc?.components[id];
          if (!c) return;
          // Remember the page, so Back to page returns to it.
          if (!main) setPageId(activePageId);
          setEditingMain({ componentId: id, variantKey: defaultVariantKey(c) });
          setSelection([]);
        },
        editing: main ? { component: main, variantKey: mainKey } : null,
        setVariantKey: (key) => setEditingMain((m) => m && { ...m, variantKey: key }),
        done: () => {
          setEditingMain(null);
          setSelection([]);
        },
      }
    : undefined;
  /**
   * Reveal in design (P6-3): a click in the code selects that layer. A layer of another page
   * opens that page; a layer of a component opens the main component, as in Design View.
   */
  const pickNode = (id: string | null) => {
    if (!id || !realDoc) return;
    const owner = ownerOf(realDoc, id);
    if (owner?.kind === "page") {
      setEditingMain(null);
      setPageId(owner.id);
    } else if (owner?.kind === "component") {
      const c = realDoc.components[owner.id];
      if (!c) return;
      if (!main) setPageId(activePageId);
      setEditingMain((m) =>
        m?.componentId === c.id ? m : { componentId: c.id, variantKey: defaultVariantKey(c) },
      );
    } else return;
    setSelection([id]);
  };
  const insertInstance = (componentId: string) => {
    const c = realDoc?.components[componentId];
    if (!doc || !page || !c) return;
    const node = newInstance(c, newId());
    const target = insertTarget(
      doc,
      main?.root ?? page.root,
      liveSelection.at(-1) ?? null,
      "button",
    );
    const failure = apply(insertOps([node], target));
    setComponentError(failure ? failure.message : null);
    if (!failure) setSelection([node.id]);
  };

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <TopBar
        host={host}
        doc={realDoc}
        pageId={main ? pageId : activePageId}
        onPageChange={(id) => {
          setEditingMain(null);
          setPageId(id);
          setSelection([]);
        }}
        onManagePages={() => setLeftTab("pages")}
        view={view}
        onViewChange={setView}
        breakpoint={activeBreakpoint}
        onBreakpointChange={setBreakpoint}
        backHref={backHref}
        BackLink={Link}
        onOpenCommands={() => setPaletteOpen(true)}
        onTour={openTour}
        tourSeen={seenTour}
        onPreview={host.preview ? () => setPreviewing(true) : undefined}
        onPublish={host.publish ? () => setPublishing(true) : undefined}
      />
      {host.sync.lastError ? (
        <p role="alert" className="border-b bg-destructive/10 px-3 py-1.5 text-sm text-destructive">
          That change couldn't be saved: {host.sync.lastError.message}
        </p>
      ) : null}
      {dropError ? (
        <div
          role="alert"
          data-testid="drop-error"
          className="flex items-center gap-2 border-b bg-destructive/10 px-3 py-1.5 text-sm text-destructive"
        >
          <span className="min-w-0 flex-1">Nothing was added. {dropError}</span>
          <button
            type="button"
            onClick={() => setDropError(null)}
            className="rounded px-1.5 text-xs underline underline-offset-2 hover:bg-destructive/10"
          >
            Dismiss
          </button>
        </div>
      ) : null}
      <div className="grid min-h-0 flex-1 grid-cols-[256px_minmax(0,1fr)_280px]">
        <aside aria-label="Left panel" data-tour="left-panel" className="min-h-0 border-r">
          <LeftPanel
            tab={leftTab}
            onTabChange={setLeftTab}
            content={{
              pages:
                realDoc && page ? (
                  <PagesPanel
                    doc={realDoc}
                    activePageId={main ? (pageId ?? "") : page.id}
                    onOpenPage={(id) => {
                      setEditingMain(null);
                      setPageId(id);
                      setSelection([]);
                    }}
                    apply={apply}
                  />
                ) : null,
              layers:
                doc && page ? (
                  <CommandContextMenu
                    commands={commands}
                    target={menuTarget}
                    onOpen={(e) => {
                      // Right-clicking a row that isn't selected selects it, as on the canvas.
                      const row = (e.target as Element).closest<HTMLElement>("[data-layer-id]");
                      const id = row?.dataset.layerId;
                      const bp = row?.dataset.layerBp as BreakpointId | undefined;
                      if (!id || !bp || liveSelection.includes(id)) return;
                      setSelection([id]);
                      setBreakpoint(bp);
                    }}
                  >
                    <div className="contents">
                      <LayersPanel
                        doc={doc}
                        page={page}
                        selection={liveSelection}
                        editing={activeBreakpoint}
                        onSelect={(ids, bp) => {
                          setSelection(ids);
                          setBreakpoint(bp);
                        }}
                        apply={(ops) => {
                          apply(ops);
                        }}
                        classes={output?.classes ?? EMPTY_CLASSES}
                        locked={locks.locked}
                        onToggleLock={locks.toggle}
                      />
                    </div>
                  </CommandContextMenu>
                ) : null,
              components: realDoc ? (
                <ComponentsPanel
                  doc={realDoc}
                  selected={liveSelection.at(-1) ?? null}
                  editingId={mainId}
                  error={componentError}
                  onCreate={(id) => componentActions?.create(id)}
                  onInsert={insertInstance}
                  onEditMain={(id) => componentActions?.editMain(id)}
                  onRename={(id, name) => host.apply(renameComponentOps(realDoc, id, name))}
                  onDelete={(id) => {
                    const failure = host.apply(deleteComponentOps(realDoc, id, newId));
                    setComponentError(failure ? failure.message : null);
                    if (!failure && id === mainId) componentActions?.done();
                  }}
                />
              ) : null,
              variables: doc ? <VariablesPanel doc={doc} apply={apply} preview={preview} /> : null,
              assets: realDoc ? (
                <AssetsPanel
                  doc={realDoc}
                  host={host.assets}
                  pickers={host.pickers}
                  apply={host.apply}
                  onDragAsset={setDraggedAsset}
                  onInsert={(asset) => {
                    if (!doc || !page) return;
                    const node = imageNodeFor(asset, newId());
                    const target = insertTarget(
                      doc,
                      main?.root ?? page.root,
                      liveSelection.at(-1) ?? null,
                      "image",
                    );
                    if (!apply(insertOps([node], target))) setSelection([node.id]);
                  }}
                />
              ) : null,
            }}
          />
        </aside>
        <LiveEffect live={live} painted={livePlay.compiled} />
        <Live live={live}>
          {(output) => {
            // A font variable's new family shows while it is edited.
            const used = output?.draft ? (output.fonts ?? families) : families;
            const href = used.length ? host.pickers?.fontCssUrl([...used]) : null;
            return href ? <link rel="stylesheet" href={href} data-testid="canvas-fonts" /> : null;
          }}
        </Live>
        <main
          aria-label={view === "design" ? "Canvas" : "Code"}
          data-tour="canvas"
          className="relative min-h-0"
        >
          {view === "design" ? (
            <InsertToolbar
              onInsert={insert}
              disabled={!doc || !page || Boolean(viewing) || Boolean(planLock)}
            />
          ) : null}
          {viewing ? (
            <div
              role="status"
              data-testid="viewing-version"
              className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-sky-300 bg-sky-50 py-1 pr-1 pl-3 text-xs text-sky-950 shadow-sm"
            >
              <span>
                Viewing the version from <strong>{formatWhen(viewing.revision.createdAt)}</strong> ·
                read-only
              </span>
              <button
                type="button"
                onClick={restore}
                className="rounded-full bg-sky-600 px-2.5 py-0.5 font-medium text-white hover:bg-sky-700"
              >
                Restore this version
              </button>
              <button
                type="button"
                onClick={() => setViewing(null)}
                className="rounded-full px-2.5 py-0.5 font-medium hover:bg-sky-100"
              >
                Back to current
              </button>
            </div>
          ) : null}
          {planLock && !viewing ? (
            <div
              role="status"
              data-testid="plan-read-only"
              className="absolute top-3 left-1/2 z-20 flex w-max max-w-[90%] -translate-x-1/2 items-center gap-3 rounded-2xl border border-amber-300 bg-amber-50 py-1 pr-1 pl-3 text-xs text-amber-950 shadow-sm"
            >
              <span>{planLock.message}</span>
              <Link
                href={planLock.actionHref}
                className="shrink-0 rounded-full bg-amber-600 px-2.5 py-0.5 font-medium text-white hover:bg-amber-700"
              >
                {planLock.actionLabel}
              </Link>
            </div>
          ) : null}
          {view === "design" && main && !viewing ? (
            <div
              role="status"
              className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-violet-300 bg-violet-50 py-1 pr-1 pl-3 text-xs text-violet-900 shadow-sm"
            >
              <span>
                Editing main component <strong>{main.name}</strong>
                {main.variantProps.length ? ` · ${mainKey.replaceAll(",", ", ")}` : null}
              </span>
              <button
                type="button"
                onClick={() => componentActions?.done()}
                className="rounded-full bg-violet-600 px-2.5 py-0.5 font-medium text-white hover:bg-violet-700"
              >
                Back to page
              </button>
            </div>
          ) : null}
          {view === "design" && clipboardNotice ? (
            <div
              role="status"
              className="absolute bottom-16 left-1/2 z-20 max-w-md -translate-x-1/2 rounded-md border bg-background px-3 py-1.5 text-xs shadow-sm"
            >
              {clipboardNotice}
            </div>
          ) : null}
          {view === "design" ? (
            doc && page ? (
              // Right-click on the canvas: the selection layer selects what's under the pointer
              // first, so the menu lists the commands for that layer (or for empty canvas).
              <CommandContextMenu commands={commands} target={menuTarget}>
                <div className="contents">
                  <Canvas
                    apiRef={canvasApi}
                    breakpoints={doc.breakpoints}
                    editing={activeBreakpoint}
                    onEditingChange={setBreakpoint}
                    fitKey={page.id}
                    contentReady={compiled.status !== "loading"}
                    overlay={(ctx) => (
                      <SelectionLayer
                        {...ctx}
                        doc={doc}
                        pageRoot={page.root}
                        renderKey={textEdit ? canvasDoc : null}
                        live={live}
                        editing={activeBreakpoint}
                        onEditingChange={setBreakpoint}
                        selection={liveSelection}
                        onSelectionChange={setSelection}
                        apply={apply}
                        preview={preview}
                        guides={guides}
                        locked={locks.locked}
                        onTextEdit={
                          viewing || planLock
                            ? undefined
                            : (target, bp, caret) => {
                                const original = targetText(doc, target);
                                if (original === null) return;
                                if (bp !== activeBreakpoint) setBreakpoint(bp);
                                setTextEdit({
                                  target,
                                  bp,
                                  original,
                                  draft: original,
                                  caret: caret ?? original.length,
                                });
                              }
                        }
                        textEdit={
                          textEdit
                            ? {
                                edit: textEdit,
                                onDraft: (draft) => setTextEdit((t) => (t ? { ...t, draft } : t)),
                                onDone: finishTextEdit,
                              }
                            : null
                        }
                        imageDrop={
                          viewing || planLock
                            ? undefined
                            : {
                                size: draggedAsset
                                  ? (() => {
                                      const w = Math.min(draggedAsset.width, 480);
                                      return {
                                        width: w,
                                        height: (w * draggedAsset.height) / draggedAsset.width,
                                      };
                                    })()
                                  : FILE_DROP_SIZE,
                                onDrop: (drop, bp, data) => void dropImage(drop, bp, data),
                              }
                        }
                        comments={
                          host.comments
                            ? {
                                pins,
                                placing,
                                onPlace: (at) => {
                                  setCommentDraft({ pageId: page.id, ...at });
                                  setActiveThread(null);
                                  setPlacing(false);
                                  setRightTab("comments");
                                },
                                onOpen: (id) => {
                                  if (id === "draft") return;
                                  setActiveThread(id);
                                  setRightTab("comments");
                                },
                              }
                            : undefined
                        }
                      />
                    )}
                    renderFrame={(bp) => (
                      <Live live={bp === activeBreakpoint ? live : others}>
                        {(output) =>
                          output ? (
                            <RenderedFrame
                              doc={canvasDoc ?? doc}
                              output={output}
                              pageId={page.id}
                              breakpoint={bp}
                              options={treeOptions}
                              live={ownSheet}
                            />
                          ) : (
                            <div
                              data-zc-frame={bp}
                              className="grid h-100 place-items-center p-6 text-center text-sm text-muted-foreground"
                            >
                              {compiled.status === "error"
                                ? `The page couldn't be drawn: ${compiled.message}`
                                : null}
                            </div>
                          )
                        }
                      </Live>
                    )}
                  />
                </div>
              </CommandContextMenu>
            ) : (
              <p className="grid h-full place-items-center text-sm text-muted-foreground">
                Loading the document…
              </p>
            )
          ) : (
            <Suspense
              fallback={
                <p className="grid h-full place-items-center text-sm text-muted-foreground">
                  Loading Code View…
                </p>
              }
            >
              <Live live={project.live}>
                {(output) => (
                  <CodeView
                    files={output?.files ?? {}}
                    defaultPath={
                      (page && output?.spans.find((sp) => sp.node === page.root)?.path) ?? null
                    }
                    error={projectCompiled.status === "error" ? projectCompiled.message : null}
                    spans={output?.spans}
                    selectedNode={liveSelection.at(-1) ?? null}
                    onPickNode={pickNode}
                    access={host.code}
                    onDownload={host.downloadCode}
                  />
                )}
              </Live>
            </Suspense>
          )}
        </main>
        <aside aria-label="Right panel" data-tour="right-panel" className="min-h-0 border-l">
          <RightPanel
            tab={rightTab}
            onTabChange={setRightTab}
            content={{
              inspect:
                doc && page ? (
                  <LivePaint live={live}>
                    <VariableEditing doc={doc} apply={apply} preview={preview}>
                      <Inspector
                        doc={doc}
                        page={page}
                        selection={liveSelection}
                        bp={activeBreakpoint}
                        onBreakpointChange={setBreakpoint}
                        onSelectionChange={setSelection}
                        apply={(ops) => {
                          apply(ops);
                        }}
                        preview={preview}
                        guides={guides}
                        onGuidesChange={setGuides}
                        components={componentActions}
                        assets={host.assets}
                        exports={host.exports}
                        pickers={host.pickers}
                        onPlayAnimation={playAnimation}
                      />
                    </VariableEditing>
                  </LivePaint>
                ) : null,
              agents: <AgentsPanel desktopAgent={liveHost.desktopAgent} />,
              history: liveHost.history ? (
                <HistoryPanel
                  revisions={history.revisions}
                  loading={history.loading}
                  error={historyError ?? history.error}
                  viewing={viewing?.revision.id ?? null}
                  opening={opening}
                  onView={(r) => void viewRevision(r)}
                  compare={compare}
                  onCompareToggle={() =>
                    setCompare((c) => (c ? null : { picks: [], changes: null, error: null }))
                  }
                  onComparePick={(ref) => void pickCompare(ref)}
                  limits={history.limits}
                  onName={history.name}
                />
              ) : (
                <ComingSoon title="History">History isn't set up on this server yet.</ComingSoon>
              ),
              comments:
                host.comments && realDoc && page ? (
                  <CommentsPanel
                    doc={realDoc}
                    pageId={page.id}
                    me={host.comments.me}
                    threads={comments.threads}
                    members={comments.members}
                    loading={comments.loading}
                    error={comments.error}
                    placing={placing}
                    onTogglePlacing={() => setPlacing((p) => !p)}
                    draft={commentDraft}
                    onDraft={(a) => {
                      setCommentDraft(a);
                      if (a) setActiveThread(null);
                    }}
                    activeId={activeThread}
                    onOpen={(thread, at) => {
                      setActiveThread(thread.id);
                      setCommentDraft(null);
                      if (at.status !== "attached") return;
                      if (at.pageId !== page.id) {
                        setEditingMain(null);
                        setPageId(at.pageId);
                      }
                      setBreakpoint(pinBreakpoint(realDoc, thread.breakpoint));
                      setSelection(at.nodeId && at.nodeId !== page.root ? [at.nodeId] : []);
                    }}
                    onClose={() => setActiveThread(null)}
                    create={comments.create}
                    reply={comments.reply}
                    resolve={comments.resolve}
                    edit={comments.edit}
                    remove={comments.remove}
                  />
                ) : (
                  <ComingSoon title="Comments">
                    Comments aren't set up on this server yet.
                  </ComingSoon>
                ),
            }}
          />
        </aside>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />
      {publishing && host.publish ? (
        <PublishDialog publish={host.publish} onClose={() => setPublishing(false)} />
      ) : null}
      <ShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} commands={commands} />
      <UngroupDialog
        request={ungroupRequest}
        onCancel={() => setUngroupRequest(null)}
        onConfirm={(r) => {
          setUngroupRequest(null);
          ungroupNow(
            {
              doc,
              editing: activeBreakpoint,
              measure: (id) => measureLayer(activeBreakpoint, id),
              apply,
              setSelection,
            },
            r.id,
          );
        }}
      />
      {touring ? <EditorTour onClose={closeTour} /> : null}
      {previewing && realDoc && host.preview ? (
        <PreviewOverlay
          doc={realDoc}
          compiled={projectCompiled}
          host={host}
          origin={host.preview.origin}
          initialPageId={previewAt ?? (main ? pageId : activePageId) ?? realDoc.pages[0]?.id ?? ""}
          treeOptions={treeOptions}
          onClose={closePreview}
        />
      ) : null}
    </div>
  );
}
