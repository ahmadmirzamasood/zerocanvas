/**
 * Copy, cut and paste (P4B-1), as pure functions over the document. Copy gathers the
 * selected layers with everything they point at (components, variables, assets, linked page
 * paths). Paste turns a payload into one transaction for whichever project is open:
 *
 * - Layers always get fresh ids (code classes stay unique: the compiler numbers them, F27).
 * - Components, variables and assets keep their ids, so a paste into the same project links
 *   to the same component and variables. A component or variable the target lacks is added to
 *   it; a variable whose CSS name and type already exist there is bound to that one instead.
 * - An asset the target lacks comes along when the server copied it from the source project
 *   (`assetsToCopy`, then `copied`: the same stored file under a new asset id, P4B-12), or
 *   links to the target's asset for the same stored file. Otherwise the image becomes a
 *   placeholder. A link to a page the target lacks becomes a URL.
 */
import {
  type Asset,
  type Component,
  childrenOf,
  type Node,
  type ProjectDocument,
  type Variable,
} from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { CLIPBOARD_FORMAT, type ClipboardPayload } from "./clipboard-payload.ts";
import { componentName } from "./components.ts";
import type { InsertTarget } from "./insert.ts";
import { isAncestor, type ParentMap } from "./tree.ts";
import { cssNameFor } from "./variables.ts";

function subtree(doc: ProjectDocument, rootId: string): Node[] {
  const out: Node[] = [];
  const stack = [rootId];
  while (stack.length) {
    const n = doc.nodes[stack.pop() as string];
    if (!n) continue;
    out.push(n);
    stack.push(...[...childrenOf(n)].reverse());
  }
  return out;
}

/** A stable stand-in for a component layer id that is taken in the target project. */
export function derivedId(id: string, componentId: string): string {
  let h = 2166136261;
  for (const ch of componentId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const suffix = `-p${h.toString(36)}`;
  return id.slice(0, 64 - suffix.length) + suffix;
}

type Refs = {
  /** Variable id → replacement id (identity while copying). */
  variable: (id: string) => string;
  /** Asset id → replacement, or null when it has to go. */
  asset: (id: string) => string | null;
  /** Page id → replacement link target. */
  page: (id: string) => { type: "page"; pageId: string } | { type: "url"; href: string };
};

/**
 * Rewrites every reference inside a node, component variant or override, deep: variable refs
 * (`{ var }`) wherever they are, image fills, image and override asset ids, page links.
 */
function rewrite(value: unknown, refs: Refs): unknown {
  if (Array.isArray(value)) return value.map((v) => rewrite(v, refs));
  if (typeof value !== "object" || value === null) return value;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1 && typeof o.var === "string") return { var: refs.variable(o.var) };
  // An image fill (nodes have an id; fills don't). Without its asset there is no fill.
  if (o.type === "image" && typeof o.assetId === "string" && !("id" in o))
    return refs.asset(o.assetId) === null ? undefined : { ...o, assetId: refs.asset(o.assetId) };
  if (o.type === "page" && typeof o.pageId === "string" && keys.length === 2)
    return refs.page(o.pageId);
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    let v: unknown;
    if (k === "assetId" && typeof o[k] === "string") v = refs.asset(o[k] as string);
    else v = rewrite(o[k], refs);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** The layers to copy: no page root, no layer whose ancestor is also selected, tree order. */
export function copyRoots(
  doc: ProjectDocument,
  parents: ParentMap,
  selection: readonly string[],
  pageRoot: string | null,
): string[] {
  const candidates = selection.filter((id) => doc.nodes[id] && id !== pageRoot && parents.has(id));
  const picked = candidates.filter(
    (id) => !candidates.some((other) => other !== id && isAncestor(parents, other, id)),
  );
  const order = new Map<string, number>();
  const roots = [
    ...doc.pages.map((p) => p.root),
    ...Object.values(doc.components).map((c) => c.root),
  ];
  for (const r of roots) for (const n of subtree(doc, r)) order.set(n.id, order.size);
  return picked.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

/** Everything a paste needs to rebuild `roots` in any project. */
export function copyPayload(
  doc: ProjectDocument,
  roots: readonly string[],
): ClipboardPayload | null {
  if (!roots.length) return null;
  const nodes = roots.flatMap((r) => subtree(doc, r));
  const variables = new Set<string>();
  const assets = new Set<string>();
  const pages = new Set<string>();
  const collect: Refs = {
    variable: (id) => {
      variables.add(id);
      return id;
    },
    asset: (id) => {
      assets.add(id);
      return id;
    },
    page: (id) => {
      pages.add(id);
      return { type: "page", pageId: id };
    },
  };
  const components: ClipboardPayload["components"] = [];
  const seen = new Set<string>();
  const queue = [...nodes];
  while (queue.length) {
    const n = queue.shift() as Node;
    rewrite(n, collect);
    if (n.type !== "instance" || seen.has(n.componentId)) continue;
    const c = doc.components[n.componentId];
    if (!c) continue;
    seen.add(c.id);
    const tree = subtree(doc, c.root);
    rewrite(c.variants, collect);
    components.push({ component: c, nodes: tree });
    queue.push(...tree);
  }
  for (const c of components)
    for (const p of c.component.props)
      if (p.type === "image" && typeof p.default === "string") assets.add(p.default);
  return {
    format: CLIPBOARD_FORMAT,
    version: 1,
    projectId: doc.id,
    roots: [...roots],
    nodes,
    components,
    variables: [...variables].flatMap((id) => (doc.variables[id] ? [doc.variables[id]] : [])),
    assets: [...assets].flatMap((id) => (doc.assets[id] ? [doc.assets[id]] : [])),
    pagePaths: Object.fromEntries(
      doc.pages.filter((p) => pages.has(p.id)).map((p) => [p.id, p.path]),
    ),
  };
}

/** The copied text, one text layer per line, for apps that don't understand layers. */
export function clipboardText(payload: ClipboardPayload): string {
  return payload.nodes
    .flatMap((n) => (n.type === "text" ? [n.content.map((r) => r.text).join("")] : []))
    .join("\n");
}

const containsLink = (payload: ClipboardPayload) =>
  payload.nodes.some((n) => n.type === "link") ||
  payload.components.some((c) => c.nodes.some((n) => n.type === "link"));

/**
 * Where pasted layers go: after the copied layers when they are still selected, otherwise
 * inside the selected container (at the end), after the selected layer, or at the end of the
 * page. Links never end up inside links.
 */
export function pasteTarget(
  doc: ProjectDocument,
  parents: ParentMap,
  pageRoot: string,
  selection: readonly string[],
  payload: Pick<ClipboardPayload, "roots" | "nodes" | "components">,
): InsertTarget {
  const hasLink = containsLink(payload as ClipboardPayload);
  const inLink = (id: string) => {
    for (let p: string | undefined = id; p; p = parents.get(p))
      if (doc.nodes[p]?.type === "link") return true;
    return false;
  };
  const holds = (id: string) => {
    const n = doc.nodes[id];
    return (n?.type === "frame" || n?.type === "link") && !(hasLink && inLink(id));
  };
  const after = (id: string): InsertTarget | null => {
    let child = id;
    let parent = parents.get(child);
    while (parent && !holds(parent)) {
      child = parent;
      parent = parents.get(child);
    }
    if (!parent) return null;
    return { parentId: parent, index: childrenOf(doc.nodes[parent] as Node).indexOf(child) + 1 };
  };
  const end = (id: string) => ({ parentId: id, index: childrenOf(doc.nodes[id] as Node).length });
  const selected = [...selection].reverse().find((id) => doc.nodes[id]);
  if (selected) {
    const copied = payload.roots.filter((r) => selection.includes(r) && doc.nodes[r]);
    const last = copied.at(-1);
    if (last) return after(last) ?? end(pageRoot);
    if (selected !== pageRoot && holds(selected)) return end(selected);
    if (selected === pageRoot) return end(pageRoot);
    return after(selected) ?? end(pageRoot);
  }
  return end(pageRoot);
}

/**
 * Assets of a payload from another project that the target has neither by id nor by stored
 * file: the ones to ask the server to copy before pasting (P4B-12). Empty for a payload from
 * this project, or one without its project.
 */
export function assetsToCopy(doc: ProjectDocument, payload: ClipboardPayload): string[] {
  if (!payload.projectId || payload.projectId === doc.id) return [];
  const keys = new Set(Object.values(doc.assets).map((a) => a.key));
  return payload.assets.filter((a) => !doc.assets[a.id] && !keys.has(a.key)).map((a) => a.id);
}

export type PasteResult = {
  ops: Op[];
  /** The pasted top-level layers (to select). */
  roots: string[];
  /** Images left as placeholders because the target project doesn't have their file. */
  placeholders: number;
  /** Links to pages the target lacks, turned into URLs. */
  linksToUrls: number;
  componentsAdded: number;
  variablesAdded: number;
};

/**
 * One transaction that pastes `payload` at `target`; null when it can't be pasted here.
 * `copied` maps source asset ids to the assets the server added to this project for them.
 */
export function pasteOps(
  doc: ProjectDocument,
  payload: ClipboardPayload,
  target: InsertTarget,
  newId: () => string,
  copied: Readonly<Record<string, Asset>> = {},
): PasteResult | null {
  const ops: Op[] = [];

  // Asset id here for a payload asset id, or null when the target can't have its file.
  const sources = new Map(payload.assets.map((a) => [a.id, a]));
  const byKey = new Map(Object.values(doc.assets).map((a) => [a.key, a.id]));
  const added = new Map<string, Asset>();
  const assetFor = (id: string): string | null => {
    if (doc.assets[id]) return id;
    const source = sources.get(id);
    const copy = copied[id];
    if (copy) {
      // The file facts are the server's; alt text, folder and credit come with the layers.
      added.set(copy.id, {
        ...source,
        id: copy.id,
        name: copy.name,
        mime: copy.mime,
        width: copy.width,
        height: copy.height,
        bytes: copy.bytes,
        key: copy.key,
      });
      return copy.id;
    }
    return (source && byKey.get(source.key)) ?? null;
  };

  const varIds = new Map<string, string>();
  const cssNames = new Set(Object.values(doc.variables).map((v) => v.cssName));
  let variablesAdded = 0;
  for (const v of payload.variables) {
    if (doc.variables[v.id]) {
      varIds.set(v.id, v.id);
      continue;
    }
    const same = Object.values(doc.variables).find(
      (t) => t.cssName === v.cssName && t.type === v.type,
    );
    if (same) {
      varIds.set(v.id, same.id);
      continue;
    }
    let cssName = v.cssName;
    if (cssNames.has(cssName)) {
      const base = cssNameFor(v.group, v.name);
      for (let i = 2; cssNames.has(cssName); i++) cssName = `${base}-${i}`;
    }
    cssNames.add(cssName);
    varIds.set(v.id, v.id);
    ops.push({ op: "upsertVariable", variable: { ...v, cssName } as Variable });
    variablesAdded++;
  }

  let placeholders = 0;
  let linksToUrls = 0;
  const refs: Refs = {
    variable: (id) => varIds.get(id) ?? id,
    asset: (id) => {
      const here = assetFor(id);
      if (here === null) placeholders++;
      return here;
    },
    page: (id) => {
      if (doc.pages.some((p) => p.id === id)) return { type: "page", pageId: id };
      linksToUrls++;
      return { type: "url", href: payload.pagePaths[id] ?? "/" };
    },
  };
  // An image layer whose asset is missing gets `assetId: null`, the placeholder.
  const fixNode = (n: Node): Node => rewrite(n, refs) as Node;

  const components = new Map<string, Component>(Object.entries(doc.components));
  /** Each component's layer ids in the target, to fit instance overrides to them. */
  const trees = new Map<string, Set<string>>();
  for (const c of components.values())
    trees.set(c.id, new Set(subtree(doc, c.root).map((x) => x.id)));
  const taken = new Set(Object.keys(doc.nodes));
  let componentsAdded = 0;
  for (const entry of payload.components) {
    if (components.has(entry.component.id)) continue;
    // Projects made from the same template share layer ids; a component whose layer ids are
    // taken here gets derived ones (stable, so later pastes still find them).
    const clash = entry.nodes.some((x) => taken.has(x.id));
    const id = (x: string) => (clash ? derivedId(x, entry.component.id) : x);
    const c = entry.component;
    const component: Component = {
      ...c,
      name: componentName({ ...doc, components: Object.fromEntries(components) }, c.name),
      root: id(c.root),
      props: c.props.map((p) => ({
        ...p,
        target: { ...p.target, nodeId: id(p.target.nodeId) },
        default:
          p.type === "image" && typeof p.default === "string" ? assetFor(p.default) : p.default,
      })),
      variants: Object.fromEntries(
        Object.entries(rewrite(c.variants, refs) as Component["variants"]).map(([k, v]) => [
          k,
          Object.fromEntries(Object.entries(v).map(([nodeId, s]) => [id(nodeId), s])),
        ]),
      ),
    };
    const nodes = entry.nodes.map((x) => {
      const out = fixNode(x) as Node & { children?: string[] };
      out.id = id(x.id);
      if (out.children) out.children = out.children.map(id);
      return out as Node;
    });
    for (const x of nodes) taken.add(x.id);
    components.set(component.id, component);
    trees.set(component.id, new Set(nodes.map((x) => x.id)));
    ops.push({ op: "addComponent", component, nodes });
    componentsAdded++;
  }
  // Instance overrides are keyed by the component's layer ids: map them to the target's.
  const fitOverrides = (x: Node): Node => {
    if (x.type !== "instance") return x;
    const tree = trees.get(x.componentId);
    if (!tree) return x;
    const nodes: typeof x.overrides.nodes = {};
    for (const [k, o] of Object.entries(x.overrides.nodes)) {
      const key = tree.has(k) ? k : derivedId(k, x.componentId);
      if (tree.has(key)) nodes[key] = o;
    }
    return { ...x, overrides: { ...x.overrides, nodes } };
  };
  for (const op of ops) if (op.op === "addComponent") op.nodes = op.nodes.map(fitOverrides);

  const ids = new Map(payload.nodes.map((n) => [n.id, newId()]));
  const byId = new Map(payload.nodes.map((n) => [n.id, n]));
  const copy = (n: Node): Node => {
    const out = fitOverrides(fixNode(n)) as Node & { children?: string[] };
    out.id = ids.get(n.id) as string;
    if ("children" in out && out.children)
      out.children = out.children.map((c) => ids.get(c) as string);
    if (out.type === "instance") {
      // Image prop values are asset ids too.
      const c = components.get(out.componentId);
      for (const p of c?.props ?? []) {
        const value = out.overrides.props[p.name];
        if (p.type === "image" && typeof value === "string") {
          const here = assetFor(value);
          out.overrides.props[p.name] = here;
          if (here === null) placeholders++;
        }
      }
    }
    return out;
  };
  const roots: string[] = [];
  payload.roots.forEach((rootId, i) => {
    const root = byId.get(rootId);
    if (!root) return;
    const tree: Node[] = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.shift() as Node;
      tree.push(copy(n));
      for (const c of childrenOf(n)) {
        const child = byId.get(c);
        if (child) stack.push(child);
      }
    }
    ops.push({
      op: "insertNodes",
      parentId: target.parentId,
      index: target.index + i,
      nodes: tree,
    });
    roots.push(ids.get(rootId) as string);
  });
  if (!roots.length) return null;
  // The copied assets go first, so the layers and components that use them validate.
  ops.unshift(...[...added.values()].map((asset): Op => ({ op: "upsertAsset", asset })));
  return { ops, roots, placeholders, linksToUrls, componentsAdded, variablesAdded };
}

/** A text layer holding pasted plain text, styled like `base` (a fresh text layer). */
export function textLayer(text: string, id: string, base: Node): Node | null {
  const content = text.replace(/\r\n?/g, "\n").trim();
  if (!content || base.type !== "text") return null;
  return { ...base, id, name: content.slice(0, 40), content: [{ text: content.slice(0, 50_000) }] };
}

/**
 * A paste summary for the status line, or null when nothing needs saying. `reason` says why
 * images stayed behind (the server's message, e.g. a plan limit).
 */
export function pasteNotice(r: PasteResult, reason?: string): string | null {
  const parts: string[] = [];
  if (r.placeholders) {
    const what =
      r.placeholders === 1
        ? "1 image from another project is now a placeholder"
        : `${r.placeholders} images from another project are now placeholders`;
    const it = r.placeholders === 1 ? "it" : "them";
    parts.push(
      reason ? `${what} (${reason.replace(/\.$/, "")}.)` : `${what}: add ${it} from Assets`,
    );
  }
  if (r.linksToUrls)
    parts.push(
      `${r.linksToUrls} link${r.linksToUrls === 1 ? "" : "s"} to pages this project doesn't have now point${r.linksToUrls === 1 ? "s" : ""} to a URL`,
    );
  if (r.componentsAdded)
    parts.push(`${r.componentsAdded} component${r.componentsAdded === 1 ? "" : "s"} added`);
  if (r.variablesAdded)
    parts.push(`${r.variablesAdded} variable${r.variablesAdded === 1 ? "" : "s"} added`);
  return parts.length ? `Pasted. ${parts.join(". ")}.` : null;
}
