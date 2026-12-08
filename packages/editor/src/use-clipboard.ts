/**
 * Copy, cut and paste on the canvas (P4B-1). The keyboard shortcuts are left to the browser
 * (the commands are `native`), whose copy/cut/paste events give access to the system
 * clipboard without a permission prompt; the palette's commands start the same events, or
 * use the async Clipboard API when the browser won't. Clipboard content is untrusted: it is
 * decoded and validated (`decodeClipboardHtml`) and every paste is one validated transaction.
 * Layers from another project of the workspace bring their images: the server adds this
 * project's rows for the same stored files first (`AssetHost.copy`, P4B-12).
 */
import { type Node, newId, type ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  assetsToCopy,
  clipboardText,
  copyPayload,
  copyRoots,
  pasteNotice,
  pasteOps,
  pasteTarget,
  textLayer,
} from "./clipboard.ts";
import { decodeClipboardHtml, encodeClipboardHtml } from "./clipboard-payload.ts";
import { deleteOps } from "./gestures.ts";
import type { AssetHost, CopiedAssets } from "./host.ts";
import { createNodes } from "./insert.ts";
import { parentMap } from "./tree.ts";

export type ClipboardOptions = {
  /** Design View with a document; otherwise the browser's own behaviour is kept. */
  active: boolean;
  /** False for a past version or a read-only project: copy works, cut and paste don't. */
  editable: boolean;
  doc: ProjectDocument | null;
  pageRoot: string | null;
  selection: string[];
  apply: (ops: Op[]) => { message: string } | null;
  setSelection: (ids: string[]) => void;
  assets?: AssetHost;
  notify: (message: string) => void;
};

export type ClipboardActions = { copy: () => void; cut: () => void; paste: () => void };

type Incoming = { html: string; text: string; files: File[] };

/** Focus in a field, or text selected on the page: copy and paste are about that text. */
function textContext(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (el?.closest?.("input, textarea, select, [contenteditable], .cm-editor")) return true;
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim());
}

export function useClipboard(options: ClipboardOptions): ClipboardActions {
  // Listeners are added once; they read the latest state from here.
  const latest = useRef(options);
  latest.current = options;

  const written = useCallback((): { html: string; text: string; roots: string[] } | null => {
    const { doc, selection, pageRoot, notify } = latest.current;
    if (!doc) return null;
    const roots = copyRoots(doc, parentMap(doc), selection, pageRoot);
    const payload = copyPayload(doc, roots);
    if (!payload) return null;
    const text = clipboardText(payload);
    const html = encodeClipboardHtml(payload, text);
    if (!html) {
      notify("That selection is too large to copy. Copy fewer layers at a time.");
      return null;
    }
    return { html, text, roots };
  }, []);

  const removeCut = useCallback((roots: string[]) => {
    const { doc, apply, setSelection } = latest.current;
    if (!doc) return;
    const failure = apply(deleteOps(roots, parentMap(doc)));
    if (failure) latest.current.notify(`Couldn't cut: ${failure.message}`);
    else setSelection([]);
  }, []);

  const pasteIncoming = useCallback(async (incoming: Incoming) => {
    const { doc, pageRoot, selection, apply, setSelection, assets, notify } = latest.current;
    if (!doc || !pageRoot) return;
    const parents = parentMap(doc);
    const payload = incoming.html ? decodeClipboardHtml(incoming.html) : null;
    if (payload) {
      const wanted = assetsToCopy(doc, payload);
      let copied: CopiedAssets["assets"] = {};
      let reason: string | undefined;
      if (wanted.length && payload.projectId && assets?.copy) {
        const c = await assets.copy(payload.projectId, wanted);
        if (c.ok) {
          copied = c.assets;
          reason = c.refused[0]?.message;
        } else reason = c.message;
      }
      // The copy took a round trip: paste into the document and selection as they are now.
      const now = latest.current;
      if (!now.doc || !now.pageRoot) return;
      const r = pasteOps(
        now.doc,
        payload,
        pasteTarget(now.doc, parentMap(now.doc), now.pageRoot, now.selection, payload),
        newId,
        copied,
      );
      if (!r) return notify("Those layers can't be pasted into this project.");
      const failure = apply(r.ops);
      if (failure) return notify(`Couldn't paste: ${failure.message}`);
      setSelection(r.roots);
      const notice = pasteNotice(r, reason);
      if (notice) notify(notice);
      return;
    }
    const images = incoming.files.filter((f) => f.type.startsWith("image/"));
    if (images.length) {
      if (!assets) return notify("Images can't be uploaded here.");
      const pasted: string[] = [];
      for (const file of images) {
        const up = await assets.upload(file);
        if (!up.ok) {
          notify(`${file.name || "Image"}: ${up.message}`);
          continue;
        }
        const now = latest.current.doc ?? doc;
        const [base] = createNodes("image");
        if (base?.type !== "image") continue;
        const node: Node = {
          ...base,
          name: up.asset.name,
          assetId: up.asset.id,
          alt: up.asset.alt ?? "",
        };
        const shape = { roots: [node.id], nodes: [node], components: [] };
        const target = pasteTarget(now, parentMap(now), pageRoot, selection, shape);
        const failure = apply([
          { op: "upsertAsset", asset: up.asset },
          { op: "insertNodes", parentId: target.parentId, index: target.index, nodes: [node] },
        ]);
        if (failure) notify(`Couldn't paste the image: ${failure.message}`);
        else pasted.push(node.id);
      }
      if (pasted.length) setSelection(pasted);
      return;
    }
    const [base] = createNodes("text");
    const node = base ? textLayer(incoming.text, base.id, base) : null;
    if (!node) return;
    const shape = { roots: [node.id], nodes: [node], components: [] };
    const target = pasteTarget(doc, parents, pageRoot, selection, shape);
    const failure = apply([
      { op: "insertNodes", parentId: target.parentId, index: target.index, nodes: [node] },
    ]);
    if (failure) notify(`Couldn't paste: ${failure.message}`);
    else setSelection([node.id]);
  }, []);

  useEffect(() => {
    const onCopy = (e: ClipboardEvent, cut: boolean) => {
      if (!latest.current.active || textContext(e.target) || !e.clipboardData) return;
      if (cut && !latest.current.editable) return;
      const w = written();
      if (!w) return;
      e.preventDefault();
      e.clipboardData.setData("text/html", w.html);
      e.clipboardData.setData("text/plain", w.text);
      if (cut) removeCut(w.roots);
    };
    const copy = (e: ClipboardEvent) => onCopy(e, false);
    const cut = (e: ClipboardEvent) => onCopy(e, true);
    const paste = (e: ClipboardEvent) => {
      const { active, editable } = latest.current;
      if (!active || !editable || textContext(e.target) || !e.clipboardData) return;
      e.preventDefault();
      void pasteIncoming({
        html: e.clipboardData.getData("text/html"),
        text: e.clipboardData.getData("text/plain"),
        files: [...e.clipboardData.files],
      });
    };
    document.addEventListener("copy", copy);
    document.addEventListener("cut", cut);
    document.addEventListener("paste", paste);
    return () => {
      document.removeEventListener("copy", copy);
      document.removeEventListener("cut", cut);
      document.removeEventListener("paste", paste);
    };
  }, [written, removeCut, pasteIncoming]);

  // From the palette: try the copy event first; fall back to the async Clipboard API.
  const copyVia = useCallback(
    async (cut: boolean) => {
      if (document.execCommand?.(cut ? "cut" : "copy")) return;
      const w = written();
      if (!w) return;
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([w.html], { type: "text/html" }),
            "text/plain": new Blob([w.text], { type: "text/plain" }),
          }),
        ]);
        if (cut) removeCut(w.roots);
      } catch {
        latest.current.notify("Your browser blocked the clipboard. Use the keyboard shortcut.");
      }
    },
    [written, removeCut],
  );

  const pasteVia = useCallback(async () => {
    try {
      const items = await navigator.clipboard.read();
      const incoming: Incoming = { html: "", text: "", files: [] };
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type === "text/html") incoming.html ||= await blob.text();
          else if (type === "text/plain") incoming.text ||= await blob.text();
          else if (type.startsWith("image/"))
            incoming.files.push(new File([blob], "pasted-image", { type }));
        }
      }
      await pasteIncoming(incoming);
    } catch {
      latest.current.notify(
        "Your browser blocked reading the clipboard. Use the keyboard shortcut.",
      );
    }
  }, [pasteIncoming]);

  return useMemo(
    () => ({
      copy: () => void copyVia(false),
      cut: () => void copyVia(true),
      paste: () => void pasteVia(),
    }),
    [copyVia, pasteVia],
  );
}
