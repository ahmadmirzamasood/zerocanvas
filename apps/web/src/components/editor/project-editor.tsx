"use client";

/**
 * Connects the Design View (`@zerocanvas/editor`) to the synced document store (P2-6): room
 * connection, offline cache and undo/redo live here; the editor only reads and sends ops.
 */
import {
  type AssetHost,
  type CodeAccess,
  type CommentsHost,
  type CopiedAssets,
  DesignEditor,
  type EditorHost,
  type ExportHost,
  type HistoryHost,
  type PickerHost,
  type PublishHost,
} from "@zerocanvas/editor";
import { catalogFont, GOOGLE_FONTS } from "@zerocanvas/integrations";
import type { DocClient, DocState } from "@zerocanvas/sync";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDesktopAgentHost } from "./use-desktop-agent";

async function roomToken(projectId: string) {
  const res = await fetch(`/api/projects/${projectId}/room-token`, { method: "POST" });
  if (!res.ok) throw new Error(`Room token request failed (${res.status})`);
  return (await res.json()) as { token: string; url: string };
}

/** Uploads go through a signed URL the app issues after checking the plan (P5-4). */
function assetHost(projectId: string): AssetHost {
  const errorOf = async (res: Response, fallback: string) => {
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      return body.error?.message ?? fallback;
    } catch {
      return fallback;
    }
  };
  return {
    async upload(file) {
      const ticket = await fetch(`/api/projects/${projectId}/assets/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: file.name, bytes: file.size }),
      });
      if (!ticket.ok)
        return { ok: false, message: await errorOf(ticket, "The upload couldn't start.") };
      const { url } = (await ticket.json()) as { url: string };
      const put = await fetch(url, { method: "PUT", body: file });
      if (!put.ok)
        return { ok: false, message: await errorOf(put, "The upload failed. Try again.") };
      const { asset } = (await put.json()) as { asset: Parameters<AssetHost["url"]>[0] };
      return { ok: true, asset };
    },
    async copy(sourceProjectId, assetIds) {
      const res = await fetch(`/api/projects/${projectId}/assets/copies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceProjectId, assetIds }),
      }).catch(() => null);
      if (!res) return { ok: false, message: "The images couldn't be copied. Try again." };
      if (!res.ok)
        return {
          ok: false,
          message:
            res.status === 404
              ? "They belong to a project you can't reach from here."
              : await errorOf(res, "The images couldn't be copied. Try again."),
        };
      return { ok: true, ...((await res.json()) as Omit<CopiedAssets, "ok">) };
    },
    url: (asset, width) =>
      `/api/projects/${projectId}/files/${asset.key}${width ? `?w=${width}` : ""}`,
    async usage() {
      const res = await fetch(`/api/projects/${projectId}/assets`);
      if (!res.ok) return null;
      return ((await res.json()) as { usage: Awaited<ReturnType<AssetHost["usage"]>> }).usage;
    },
  };
}

/** Image export: the server checks the plan's largest scale before rendering (P5-9). */
/** Saves the generated project as a ZIP (Pro, P9-8). */
async function downloadCode(
  projectId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const res = await fetch(`/api/projects/${projectId}/exports/code`, { method: "POST" }).catch(
    () => null,
  );
  const file = res?.ok ? await res.blob().catch(() => null) : null;
  if (!file) {
    const body = (await res?.json().catch(() => null)) as { error?: { message?: string } } | null;
    return {
      ok: false,
      message: body?.error?.message ?? "The download didn't finish. Try again.",
    };
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download =
    /filename="([^"]+)"/.exec(res?.headers.get("content-disposition") ?? "")?.[1] ?? "project.zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  return { ok: true };
}

function exportHost(projectId: string): ExportHost {
  const endpoint = `/api/projects/${projectId}/exports/image`;
  return {
    async maxScale() {
      const res = await fetch(endpoint);
      if (!res.ok) return null;
      return ((await res.json()) as { limits: { maxScale: number } }).limits.maxScale;
    },
    async image(input) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        return { ok: false, message: body?.error?.message ?? "The export failed. Try again." };
      }
      return { ok: true, image: await res.blob() };
    },
  };
}

async function call<T>(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return {
      ok: false as const,
      message: body?.error?.message ?? "Something went wrong. Try again.",
    };
  }
  return { ok: true as const, ...((await res.json()) as T) };
}

/** Fonts, icons and photos through the app's proxies (P5-5). */
function pickerHost(projectId: string): PickerHost {
  return {
    fonts: GOOGLE_FONTS.map((f) => ({ family: f.family, weights: f.weights })),
    fontCssUrl(families) {
      const known = families.filter((f) => catalogFont(f)).sort();
      if (!known.length) return null;
      return `/api/fonts/css?${known.map((f) => `family=${encodeURIComponent(f)}`).join("&")}`;
    },
    icons: (q) => call(`/api/icons?q=${encodeURIComponent(q)}`),
    photos: (q) => call(`/api/photos?q=${encodeURIComponent(q)}`),
    importPhoto: (photoId) =>
      call(`/api/projects/${projectId}/photos`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ photoId }),
      }),
  };
}

/**
 * Comments over HTTP (P8-1). After each write the room is told, so everyone else in the
 * project refetches; `changed` is fed by the room's notifications and reconnects.
 */
function commentsHost(
  projectId: string,
  me: { id: string; name: string },
  initialThreadId: string | null,
  announce: () => void,
  changed: Set<() => void>,
): CommentsHost {
  const base = `/api/projects/${projectId}/comments`;
  const send = async <T,>(url: string, method: string, body?: unknown) => {
    const r = await call<T>(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (r.ok) announce();
    return r;
  };
  return {
    me,
    initialThreadId,
    list: () => call(base),
    create: (anchor, draft) => send(base, "POST", { ...anchor, ...draft }),
    reply: (threadId, draft) => send(`${base}/${threadId}/replies`, "POST", draft),
    resolve: (threadId, resolved) => send(`${base}/${threadId}`, "PATCH", { resolved }),
    edit: (threadId, commentId, draft) => send(`${base}/${threadId}/${commentId}`, "PATCH", draft),
    remove: (threadId, commentId) => send(`${base}/${threadId}/${commentId}`, "DELETE"),
    subscribe(onChange) {
      changed.add(onChange);
      return () => changed.delete(onChange);
    },
  };
}

/** History (P8-2): revision list, and snapshots opened with Loro (already loaded for sync). */
function historyHost(
  projectId: string,
  changed: Set<() => void>,
  checkpoint: () => Promise<string | null>,
): HistoryHost {
  const base = `/api/projects/${projectId}/revisions`;
  return {
    list: () => call(base),
    name: (revisionId, name) =>
      call(`${base}/${revisionId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      }),
    async checkpoint() {
      const revisionId = await checkpoint();
      return revisionId
        ? { ok: true, revisionId }
        : {
            ok: false,
            message: "Couldn't save this version. Check that you're online and try again.",
          };
    },
    async document(revisionId) {
      const res = await fetch(`${base}/${revisionId}/snapshot`);
      if (!res.ok) return { ok: false, message: "That version couldn't be opened. Try again." };
      const bytes = new Uint8Array(await res.arrayBuffer());
      try {
        const { snapshotToDocument } = await import("@zerocanvas/sync");
        return { ok: true, doc: snapshotToDocument(bytes) };
      } catch {
        return { ok: false, message: "That version couldn't be read." };
      }
    },
    subscribe(onChange) {
      changed.add(onChange);
      return () => changed.delete(onChange);
    },
  };
}

/** Publishing (P9-2) saves the current version first, so the link shows exactly that one. */
function publishHost(
  projectId: string,
  history: HistoryHost,
  openAt?: PublishHost["openAt"],
): PublishHost {
  const url = `/api/projects/${projectId}/temp-link`;
  const github = `/api/projects/${projectId}/github`;
  const vercel = `/api/projects/${projectId}/vercel`;
  /** Saves the current state as a version and publishes that. */
  const publish = async <T,>(to: string, input: object) => {
    const saved = await history.checkpoint();
    if (!saved.ok) return saved;
    return call<T>(to, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, revisionId: saved.revisionId }),
    });
  };
  return {
    openAt,
    link: () => call(url),
    publishLink: (input) => publish(url, input),
    removeLink: () => call(url, { method: "DELETE" }),
    github: {
      status: () => call(github),
      publish: (input) => publish(github, input),
      connectUrl: `/api/integrations/github/connect?project=${projectId}`,
      disconnect: () => call("/api/integrations/github", { method: "DELETE" }),
    },
    vercel: {
      status: () => call(vercel),
      publish: (via) => publish(vercel, { via }),
      connectUrl: `/api/integrations/vercel/connect?project=${projectId}`,
      disconnect: () => call("/api/integrations/vercel", { method: "DELETE" }),
    },
  };
}

export function ProjectEditor({
  projectId,
  projectName,
  previewOrigin,
  codeAccess,
  me,
  initialThreadId,
  openPublish,
  openPreview,
  readOnly,
  mcpUrl = null,
}: {
  projectId: string;
  projectName: string;
  /** What the workspace's plan allows with generated code (Code View copy, export, push). */
  codeAccess: CodeAccess;
  /** The usercontent origin for Preview, or null where it isn't configured. */
  previewOrigin: string | null;
  /** Remote ZeroCanvas MCP URL (used by Desktop bridge when present). */
  mcpUrl?: string | null;
  /** The signed-in user (comment author). */
  me: { id: string; name: string };
  initialThreadId: string | null;
  /** Opens the Publish dialog: the user comes back from connecting a service. */
  openPublish: PublishHost["openAt"];
  /** Opens Preview on this page id (`?preview=`, P7-14). */
  openPreview?: string;
  /** Why the plan makes this project read-only, or null (BILLING §4 downgrade rule). */
  readOnly: string | null;
}) {
  const client = useRef<DocClient | null>(null);
  const [state, setState] = useState<DocState | null>(null);
  const commentListeners = useRef(new Set<() => void>()).current;
  const historyListeners = useRef(new Set<() => void>()).current;

  useEffect(() => {
    let stopped = false;
    let unsubscribe = () => {};
    const onOnline = () => client.current?.reconnect();
    const onOffline = () => client.current?.disconnect();
    // Loads Loro (about 1.2 MB of WASM) only on this route.
    void import("@zerocanvas/sync").then(async ({ DocClient, indexedDbCache }) => {
      if (stopped) return;
      const c = new DocClient({
        projectId,
        getRoomToken: () => roomToken(projectId),
        cache: indexedDbCache(),
      });
      client.current = c;
      // Local development and e2e only: lets tests read the document they built in the UI,
      // and apply ops directly (performance tests build large pages this way). A production
      // build gets them only when built with NEXT_PUBLIC_ZEROCANVAS_TEST_HOOKS=1 (local perf runs).
      if (
        process.env.NODE_ENV !== "production" ||
        process.env.NEXT_PUBLIC_ZEROCANVAS_TEST_HOOKS === "1"
      ) {
        const w = window as unknown as {
          __zerocanvasDoc?: () => unknown;
          __zerocanvasApply?: (ops: unknown) => unknown;
        };
        w.__zerocanvasDoc = () => c.state().doc;
        w.__zerocanvasApply = (ops) => c.apply(ops as Parameters<typeof c.apply>[0]);
      }
      const offState = c.subscribe(setState);
      const offNotify = c.onNotify((topic) => {
        if (topic === "comments" || topic === null) for (const l of commentListeners) l();
        if (topic === "history" || topic === null) for (const l of historyListeners) l();
      });
      unsubscribe = () => {
        offState();
        offNotify();
      };
      await c.start();
    });
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      stopped = true;
      unsubscribe();
      client.current?.stop();
      client.current = null;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [projectId, commentListeners, historyListeners]);

  const assets = useMemo(() => assetHost(projectId), [projectId]);
  const exports = useMemo(() => exportHost(projectId), [projectId]);
  const pickers = useMemo(() => pickerHost(projectId), [projectId]);
  const meId = me.id;
  const meName = me.name;
  const comments = useMemo(
    () =>
      commentsHost(
        projectId,
        { id: meId, name: meName },
        initialThreadId,
        () => client.current?.notify("comments"),
        commentListeners,
      ),
    [projectId, meId, meName, initialThreadId, commentListeners],
  );
  const history = useMemo(
    () =>
      historyHost(projectId, historyListeners, async () =>
        client.current ? client.current.checkpoint() : null,
      ),
    [projectId, historyListeners],
  );
  const publish = useMemo(
    () => publishHost(projectId, history, openPublish),
    [projectId, history, openPublish],
  );
  const preview = useMemo(
    () => (previewOrigin ? { origin: previewOrigin, openAt: openPreview } : undefined),
    [previewOrigin, openPreview],
  );
  const desktopAgent = useDesktopAgentHost(projectId, mcpUrl);
  const host = useMemo<EditorHost>(
    () => ({
      projectName,
      doc: state?.doc ?? null,
      sync: state
        ? {
            status: state.status,
            pending: state.pending,
            canUndo: state.canUndo,
            canRedo: state.canRedo,
            lastError: state.lastError,
          }
        : { status: "loading", pending: 0, canUndo: false, canRedo: false, lastError: null },
      // DocClient.apply returns null on success, so don't coalesce it.
      apply: (ops, options) =>
        client.current
          ? client.current.apply(ops, options)
          : { message: "The editor is still loading." },
      undo: () => client.current?.undo(),
      redo: () => client.current?.redo(),
      assets,
      exports,
      pickers,
      preview,
      code: codeAccess,
      readOnly: readOnly
        ? { message: readOnly, actionHref: "/settings/billing", actionLabel: "See plans" }
        : null,
      downloadCode: () => downloadCode(projectId),
      comments,
      history,
      publish,
      desktopAgent,
    }),
    [
      projectId,
      projectName,
      state,
      assets,
      exports,
      pickers,
      preview,
      codeAccess,
      readOnly,
      comments,
      history,
      publish,
      desktopAgent,
    ],
  );

  return <DesignEditor host={host} backHref="/dashboard" Link={Link} />;
}
