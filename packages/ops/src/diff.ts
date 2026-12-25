/**
 * The ops that turn one document into another (P8-2). Restoring a revision applies
 * `diffOps(current, revision)` as one ordinary transaction: validated like any edit, recorded
 * as a new revision, and undoable. Nothing is ever rewound or deleted from history.
 *
 * Ops run in order and the document is validated only at the end of the transaction, so the
 * list is built against a small simulation of the tree (existence, parents, children, pages):
 *   1. settings, breakpoints, new or changed variables and assets;
 *   2. replacements: layers whose type, component or "rootness" changed, and pages or
 *      components whose root changed, are removed first and re-created from the target;
 *   3. new pages and components (root only), then every target tree top-down: each child is
 *      moved or inserted (without children) into place, and kept layers get field, style and
 *      override changes;
 *   4. leftovers are deleted (layers, then pages and components), pages are updated and
 *      reordered, components updated, removed variables and assets deleted.
 */
import {
  BREAKPOINT_IDS,
  childrenOf,
  type Node,
  own,
  type Page,
  type ProjectDocument,
} from "@zerocanvas/model";
import { NODE_FIELDS, NULLABLE_NODE_FIELDS, type Op } from "./ops.ts";

/** JSON with sorted keys: equal values compare equal whatever their key order. */
function key(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
const same = (a: unknown, b: unknown) => key(a) === key(b);

const SETTABLE: ReadonlySet<string> = new Set(NODE_FIELDS);
/** Node keys handled by structure, style or overrides rather than `setNodeFields`. */
const STRUCTURAL = new Set(["id", "type", "style", "children", "componentId", "overrides"]);

const isContainer = (n: Node) => n.type === "frame" || n.type === "link";

function rootsOf(doc: ProjectDocument): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of doc.pages) out.set(p.root, `page:${p.id}`);
  for (const c of Object.values(doc.components)) out.set(c.root, `component:${c.id}`);
  return out;
}

/** True when `setNodeFields` and friends can't turn `from` into `to` (same id). */
function needsReplace(from: Node, to: Node): boolean {
  if (from.type !== to.type) return true;
  if (from.type === "instance" && to.type === "instance" && from.componentId !== to.componentId)
    return true;
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  for (const k of keys) {
    if (STRUCTURAL.has(k) || SETTABLE.has(k)) continue;
    if (!same((from as Record<string, unknown>)[k], (to as Record<string, unknown>)[k]))
      return true;
  }
  return false;
}

/** A node as it is inserted: containers start empty; their children are placed one by one. */
const bare = (n: Node): Node =>
  (isContainer(n) ? { ...structuredClone(n), children: [] } : structuredClone(n)) as Node;

export function diffOps(from: ProjectDocument, to: ProjectDocument): Op[] {
  const ops: Op[] = [];

  // ---- simulation of the working tree ----
  const exists = new Set(Object.keys(from.nodes));
  const kids = new Map<string, string[]>();
  const parent = new Map<string, string>();
  for (const n of Object.values(from.nodes)) {
    if (!isContainer(n)) continue;
    kids.set(n.id, [...childrenOf(n)]);
    for (const c of childrenOf(n)) parent.set(c, n.id);
  }
  const pages = from.pages.map((p) => p.id);
  const pageRoot = new Map(from.pages.map((p) => [p.id, p.root]));
  const components = new Map(Object.values(from.components).map((c) => [c.id, c.root]));
  /** Layers inserted in this diff: they already hold the target's fields. */
  const fresh = new Set<string>();

  const dropSubtree = (id: string) => {
    const stack = [id];
    while (stack.length) {
      const n = stack.pop() as string;
      if (!exists.has(n)) continue;
      exists.delete(n);
      fresh.delete(n);
      stack.push(...(kids.get(n) ?? []));
      kids.delete(n);
      parent.delete(n);
    }
  };
  const detach = (id: string) => {
    const p = parent.get(id);
    if (p)
      kids.set(
        p,
        (kids.get(p) ?? []).filter((c) => c !== id),
      );
    parent.delete(id);
  };
  const deleteNode = (id: string) => {
    if (!exists.has(id) || !parent.has(id)) return;
    ops.push({ op: "deleteNode", nodeId: id });
    detach(id);
    dropSubtree(id);
  };
  const deletePage = (id: string) => {
    const root = pageRoot.get(id);
    if (root === undefined) return;
    ops.push({ op: "deletePage", pageId: id });
    pages.splice(pages.indexOf(id), 1);
    pageRoot.delete(id);
    dropSubtree(root);
  };
  const deleteComponent = (id: string) => {
    const root = components.get(id);
    if (root === undefined) return;
    ops.push({ op: "deleteComponent", componentId: id });
    components.delete(id);
    dropSubtree(root);
  };

  // ---- 1. settings, breakpoints, variables, assets ----
  if (!same(from.settings, to.settings)) ops.push({ op: "setSettings", settings: to.settings });
  for (const bp of BREAKPOINT_IDS) {
    const a = from.breakpoints[bp]?.width ?? null;
    const b = to.breakpoints[bp]?.width ?? null;
    if (a !== b) ops.push({ op: "setBreakpoint", breakpoint: bp, width: b });
  }
  for (const v of Object.values(to.variables))
    if (!same(own(from.variables, v.id), v)) ops.push({ op: "upsertVariable", variable: v });
  for (const a of Object.values(to.assets))
    if (!same(own(from.assets, a.id), a)) ops.push({ op: "upsertAsset", asset: a });

  // ---- 2. replacements ----
  const fromRoots = rootsOf(from);
  const toRoots = rootsOf(to);
  for (const p of from.pages) {
    const target = to.pages.find((t) => t.id === p.id);
    const rootReused =
      own(to.nodes, p.root) !== undefined && toRoots.get(p.root) !== `page:${p.id}`;
    if ((target && target.root !== p.root) || rootReused) deletePage(p.id);
  }
  for (const c of Object.values(from.components)) {
    const target = own(to.components, c.id);
    const rootReused =
      own(to.nodes, c.root) !== undefined && toRoots.get(c.root) !== `component:${c.id}`;
    if ((target && target.root !== c.root) || rootReused) deleteComponent(c.id);
  }
  for (const [id, n] of Object.entries(from.nodes)) {
    const t = own(to.nodes, id);
    if (!t || !exists.has(id)) continue;
    const becameRoot = toRoots.has(id) && !fromRoots.has(id);
    if (becameRoot || needsReplace(n, t)) deleteNode(id);
  }

  // ---- 3. new pages and components, then every target tree top-down ----
  for (const p of to.pages) {
    if (pageRoot.has(p.id)) continue;
    const root = to.nodes[p.root] as Node;
    ops.push({ op: "addPage", index: pages.length, page: p, nodes: [bare(root)] });
    pages.push(p.id);
    pageRoot.set(p.id, p.root);
    exists.add(root.id);
    fresh.add(root.id);
    kids.set(root.id, []);
  }
  for (const c of Object.values(to.components)) {
    if (components.has(c.id)) continue;
    const root = to.nodes[c.root] as Node;
    ops.push({ op: "addComponent", component: c, nodes: [bare(root)] });
    components.set(c.id, c.root);
    exists.add(root.id);
    fresh.add(root.id);
    if (isContainer(root)) kids.set(root.id, []);
  }

  const update = (id: string) => {
    if (fresh.has(id)) return;
    const a = from.nodes[id] as Node;
    const b = to.nodes[id] as Node;
    const fields: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (STRUCTURAL.has(k)) continue;
      const va = (a as Record<string, unknown>)[k];
      const vb = (b as Record<string, unknown>)[k];
      if (same(va, vb)) continue;
      fields[k] = vb === undefined ? (NULLABLE_NODE_FIELDS.has(k) ? undefined : null) : vb;
    }
    for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
    if (Object.keys(fields).length)
      ops.push({ op: "setNodeFields", nodeId: id, fields: fields as never });
    for (const bp of BREAKPOINT_IDS) {
      const sa = (a.style[bp] ?? {}) as Record<string, unknown>;
      const sb = (b.style[bp] ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(sb))
        if (!same(sa[k], sb[k]))
          ops.push({ op: "setProp", nodeId: id, breakpoint: bp, key: k as never, value: sb[k] });
      for (const k of Object.keys(sa))
        if (!(k in sb)) ops.push({ op: "resetProp", nodeId: id, breakpoint: bp, key: k as never });
    }
    if (a.type === "instance" && b.type === "instance") {
      for (const kind of ["variant", "props", "nodes"] as const) {
        const oa = a.overrides[kind] as Record<string, unknown>;
        const ob = b.overrides[kind] as Record<string, unknown>;
        for (const k of Object.keys(ob))
          if (!Object.hasOwn(oa, k) || !same(oa[k], ob[k]))
            ops.push({ op: "setInstanceOverride", nodeId: id, kind, key: k, value: ob[k] });
        for (const k of Object.keys(oa))
          if (!Object.hasOwn(ob, k))
            ops.push({ op: "setInstanceOverride", nodeId: id, kind, key: k });
      }
    }
  };

  const place = (id: string, parentId: string, index: number) => {
    const list = kids.get(parentId) ?? [];
    if (exists.has(id)) {
      if (parent.get(id) === parentId && list[index] === id) return;
      ops.push({ op: "moveNode", nodeId: id, parentId, index });
      detach(id);
    } else {
      const node = to.nodes[id] as Node;
      ops.push({ op: "insertNodes", parentId, index, nodes: [bare(node)] });
      exists.add(id);
      fresh.add(id);
      if (isContainer(node)) kids.set(id, []);
    }
    const target = kids.get(parentId) ?? [];
    target.splice(index, 0, id);
    kids.set(parentId, target);
    parent.set(id, parentId);
  };

  const walk = (id: string) => {
    update(id);
    const n = to.nodes[id] as Node;
    for (const [i, c] of childrenOf(n).entries()) {
      place(c, id, i);
      walk(c);
    }
  };
  for (const p of to.pages) walk(p.root);
  for (const c of Object.values(to.components)) walk(c.root);

  // ---- 4. leftovers, pages, components, variables, assets ----
  for (const id of [...exists]) {
    if (own(to.nodes, id)) continue;
    const p = parent.get(id);
    // Only the top of a removed branch; a removed page or component takes its whole tree.
    if (p && own(to.nodes, p)) deleteNode(id);
  }
  for (const id of [...pageRoot.keys()]) if (!to.pages.some((p) => p.id === id)) deletePage(id);
  for (const id of [...components.keys()]) if (!own(to.components, id)) deleteComponent(id);
  // A removed branch under a removed parent that stays (a layer whose parent is deleted
  // above but which itself is kept) can't happen: every kept layer was placed in step 3.
  for (const id of [...exists]) if (!own(to.nodes, id) && parent.has(id)) deleteNode(id);

  for (const p of to.pages) {
    const a = from.pages.find((x) => x.id === p.id);
    if (!a || !pageRoot.has(p.id)) continue;
    const fields: Record<string, unknown> = {};
    for (const k of ["name", "path", "seo", "code"] as const) {
      const va = (a as Page)[k];
      const vb = p[k];
      if (!same(va, vb)) fields[k] = vb === undefined ? null : vb;
    }
    if (Object.keys(fields).length)
      ops.push({ op: "updatePage", pageId: p.id, fields: fields as never });
  }
  for (const [i, p] of to.pages.entries()) {
    if (pages[i] === p.id) continue;
    ops.push({ op: "movePage", pageId: p.id, index: i });
    pages.splice(pages.indexOf(p.id), 1);
    pages.splice(i, 0, p.id);
  }
  for (const c of Object.values(to.components)) {
    const a = own(from.components, c.id);
    if (!a || a.root !== c.root) continue;
    const fields: Record<string, unknown> = {};
    for (const k of ["name", "props", "variantProps", "variants"] as const)
      if (!same(a[k], c[k])) fields[k] = c[k];
    if (Object.keys(fields).length)
      ops.push({ op: "updateComponent", componentId: c.id, fields: fields as never });
  }
  for (const id of Object.keys(from.variables))
    if (!own(to.variables, id)) ops.push({ op: "deleteVariable", variableId: id });
  for (const id of Object.keys(from.assets))
    if (!own(to.assets, id)) ops.push({ op: "deleteAsset", assetId: id });
  return ops;
}
