/**
 * Deletes that keep the design looking the same (PRD F11, F12): removing a variable first
 * writes its values into every layer that used it, and removing a component first detaches
 * every instance into plain layers. Shared by the editor panels and the agent/MCP tools, so
 * both produce the same ops and one transaction (one undo step).
 */
import {
  activeBreakpoints,
  BREAKPOINT_IDS,
  type BreakpointId,
  type Component,
  childrenOf,
  type InstanceNode,
  type Node,
  own,
  type ProjectDocument,
  type PropKey,
  type Props,
  type StyleOverride,
  type Variable,
} from "@zerocanvas/model";
import type { Op } from "./ops.ts";

type FontValue = Extract<Variable, { type: "font" }>["value"]["desktop"];

function parentMap(doc: ProjectDocument): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of Object.values(doc.nodes)) for (const c of childrenOf(n)) out.set(c, n.id);
  return out;
}

function subtree(doc: ProjectDocument, rootId: string): Node[] {
  const out: Node[] = [];
  const stack = [rootId];
  while (stack.length) {
    const n = own(doc.nodes, stack.pop() as string);
    if (!n) continue;
    out.push(n);
    stack.push(...[...childrenOf(n)].reverse());
  }
  return out;
}

/** A variable's value at a breakpoint after the desktop → tablet → mobile cascade. */
export function valueAt<V extends Variable>(
  doc: ProjectDocument,
  v: V,
  bp: BreakpointId,
): V["value"]["desktop"] {
  let value: V["value"]["desktop"] = v.value.desktop;
  for (const b of activeBreakpoints(doc.breakpoints)) {
    value = (v.value[b] as V["value"]["desktop"] | undefined) ?? value;
    if (b === bp) break;
  }
  return value;
}

/** The layer props a font variable supplies, and the part of its value each one takes. */
export const FONT_PARTS = [
  ["fontFamily", "family"],
  ["fontWeight", "weight"],
  ["fontSize", "size"],
  ["lineHeight", "lineHeight"],
  ["letterSpacing", "letterSpacing"],
] as const satisfies readonly (readonly [PropKey, keyof FontValue])[];

/** `value` with every `{ var: id }` inside it replaced by `literal`. */
function replaceRef(value: unknown, id: string, literal: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => replaceRef(v, id, literal));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (Object.keys(o).length === 1 && o.var === id) return literal;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, replaceRef(v, id, literal)]));
  }
  return value;
}

function refersTo(value: unknown, id: string): boolean {
  if (Array.isArray(value)) return value.some((v) => refersTo(v, id));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (o.var === id && Object.keys(o).length === 1) return true;
    return Object.values(o).some((v) => refersTo(v, id));
  }
  return false;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The props to write so a style shows, at every breakpoint, the literal values the variable
 * gave it. Per-breakpoint variable values become per-breakpoint overrides where the layer had
 * none. With `from`, wider breakpoints keep following the variable (font variables only).
 */
function detachStyle(
  doc: ProjectDocument,
  style: StyleOverride,
  v: Variable,
  from: BreakpointId = "desktop",
): { bp: BreakpointId; key: PropKey; value: unknown }[] {
  const writes: { bp: BreakpointId; key: PropKey; value: unknown }[] = [];
  const next: Record<BreakpointId, Record<string, unknown>> = {
    desktop: { ...style.desktop },
    tablet: { ...style.tablet },
    mobile: { ...style.mobile },
  };
  const write = (bp: BreakpointId, key: PropKey, value: unknown) => {
    writes.push({ bp, key, value });
    if (value === undefined) delete next[bp][key];
    else next[bp][key] = value;
  };
  const active = activeBreakpoints(doc.breakpoints);
  const order = [...active, ...BREAKPOINT_IDS.filter((b) => !active.includes(b))];
  const cascaded = (
    s: Record<BreakpointId, Props | Record<string, unknown> | undefined>,
    bp: BreakpointId,
    key: PropKey,
  ) => {
    if (!active.includes(bp)) return s[bp]?.[key as keyof typeof s.desktop];
    let out: unknown;
    for (const b of active) {
      const x = s[b]?.[key as keyof typeof s.desktop];
      if (x !== undefined) out = x;
      if (b === bp) break;
    }
    return out;
  };
  const orig = style as Record<BreakpointId, Props | undefined>;

  if (v.type === "font") {
    const narrower = order.slice(order.indexOf(from));
    for (const bp of narrower) {
      if (!refersTo(cascaded(orig, bp, "font"), v.id)) continue;
      const fv = valueAt(doc, v, bp);
      for (const [key, part] of FONT_PARTS) {
        const own = cascaded(orig, bp, key);
        const want = own ?? fv[part];
        if (!same(cascaded(next, bp, key), want)) write(bp, key, want);
      }
    }
    for (const bp of narrower) if (refersTo(style[bp]?.font, v.id)) write(bp, "font", undefined);
    return writes;
  }

  const keys = new Set<PropKey>();
  for (const bp of BREAKPOINT_IDS)
    for (const [k, x] of Object.entries(style[bp] ?? {}))
      if (refersTo(x, v.id)) keys.add(k as PropKey);
  for (const key of keys) {
    for (const bp of order) {
      const was = cascaded(orig, bp, key);
      if (!refersTo(was, v.id)) continue;
      const want = replaceRef(was, v.id, valueAt(doc, v, bp));
      if (!same(cascaded(next, bp, key), want)) write(bp, key, want);
    }
  }
  return writes;
}

function detachNodeOps(doc: ProjectDocument, node: Node, v: Variable, from?: BreakpointId): Op[] {
  return detachStyle(doc, node.style, v, from).map((w) =>
    w.value === undefined
      ? { op: "resetProp", nodeId: node.id, breakpoint: w.bp, key: w.key }
      : { op: "setProp", nodeId: node.id, breakpoint: w.bp, key: w.key, value: w.value },
  );
}

/**
 * Detaches one layer from the font variable it has at `from`, there and at narrower
 * breakpoints. It keeps the look the variable gave it; the variable and other layers stay.
 */
export function detachFontOps(doc: ProjectDocument, nodeId: string, from: BreakpointId): Op[] {
  const node = own(doc.nodes, nodeId);
  if (!node) return [];
  let font: Props["font"];
  for (const bp of activeBreakpoints(doc.breakpoints)) {
    font = node.style[bp]?.font ?? font;
    if (bp === from) break;
  }
  const v = font && own(doc.variables, font.var);
  return v ? detachNodeOps(doc, node, v, from) : [];
}

/** Detaches every use of the variable, then deletes it: one transaction, one undo step. */
export function deleteVariableOps(doc: ProjectDocument, id: string): Op[] {
  const v = own(doc.variables, id);
  if (!v) return [];
  const ops: Op[] = [];
  for (const node of Object.values(doc.nodes)) {
    ops.push(...detachNodeOps(doc, node, v));
    if (node.type !== "instance") continue;
    for (const [nodeId, o] of Object.entries(node.overrides.nodes)) {
      if (!o.style || !refersTo(o.style, id)) continue;
      const style: StyleOverride = structuredClone(o.style);
      for (const w of detachStyle(doc, o.style, v)) {
        style[w.bp] ??= {};
        const props = style[w.bp] as Record<string, unknown>;
        if (w.value === undefined) delete props[w.key];
        else props[w.key] = w.value;
      }
      ops.push({
        op: "setInstanceOverride",
        nodeId: node.id,
        kind: "nodes",
        key: nodeId,
        value: { ...o, style },
      });
    }
  }
  for (const c of Object.values(doc.components)) {
    if (!refersTo(c.variants, id)) continue;
    const variants = structuredClone(c.variants);
    for (const styles of Object.values(variants))
      for (const style of Object.values(styles)) {
        if (!refersTo(style, id)) continue;
        // detachStyle reads the original before this loop writes into the same object.
        for (const w of detachStyle(doc, structuredClone(style), v)) {
          style[w.bp] ??= {};
          const props = style[w.bp] as Record<string, unknown>;
          if (w.value === undefined) delete props[w.key];
          else props[w.key] = w.value;
        }
      }
    ops.push({ op: "updateComponent", componentId: c.id, fields: { variants } });
  }
  ops.push({ op: "deleteVariable", variableId: id });
  return ops;
}

// ——— Components ———

export function instancesOf(doc: ProjectDocument, componentId: string): InstanceNode[] {
  return Object.values(doc.nodes).filter(
    (n): n is InstanceNode => n.type === "instance" && n.componentId === componentId,
  );
}

/** "size=large,tone=dark" for the instance's chosen (or default) values. */
export function variantKey(c: Component, selected: Record<string, string>): string {
  return c.variantProps.map((vp) => `${vp.name}=${own(selected, vp.name) ?? vp.default}`).join(",");
}

export function mergeStyle<T extends StyleOverride>(base: T, over: StyleOverride | undefined): T {
  if (!over) return base;
  const out = structuredClone(base) as Record<BreakpointId, Props | undefined>;
  for (const bp of BREAKPOINT_IDS) {
    const o = over[bp];
    if (o) out[bp] = { ...(out[bp] ?? {}), ...o };
  }
  return out as T;
}

/**
 * Replaces an instance with a plain copy of its component's layers (new ids), with the
 * instance's variant, prop values and overrides applied, in one transaction.
 */
export function detachOps(
  doc: ProjectDocument,
  instanceId: string,
  newId: () => string,
): { ops: Op[]; rootId: string } | null {
  const inst = own(doc.nodes, instanceId);
  if (inst?.type !== "instance") return null;
  const c = own(doc.components, inst.componentId);
  const parent = parentMap(doc).get(instanceId);
  if (!c || !parent) return null;
  const index = childrenOf(doc.nodes[parent] as Node).indexOf(instanceId);
  const variant = own(c.variants, variantKey(c, inst.overrides.variant)) ?? {};
  const ids = new Map(subtree(doc, c.root).map((n) => [n.id, newId()]));
  const props = new Map<string, Record<string, unknown>>();
  for (const p of c.props) {
    const value = Object.hasOwn(inst.overrides.props, p.name)
      ? inst.overrides.props[p.name]
      : p.default;
    const o = props.get(p.target.nodeId) ?? {};
    o[p.target.field] = value;
    props.set(p.target.nodeId, o);
  }
  const nodes = subtree(doc, c.root).map((orig) => {
    const n = structuredClone(orig) as Node & Record<string, unknown>;
    n.id = ids.get(orig.id) as string;
    if ("children" in n) n.children = (n.children as string[]).map((id) => ids.get(id) as string);
    n.style = mergeStyle(n.style, own(variant, orig.id));
    const p = props.get(orig.id) ?? {};
    if (typeof p.content === "string" && n.type === "text") n.content = [{ text: p.content }];
    if (p.assetId !== undefined && n.type === "image") n.assetId = p.assetId as string | null;
    if (typeof p.href === "string" && n.type === "link") n.target = { type: "url", href: p.href };
    if (p.visible === false) n.hidden = { desktop: true };
    const o = own(inst.overrides.nodes, orig.id);
    if (o) {
      n.style = mergeStyle(n.style, o.style);
      if (o.content && n.type === "text") n.content = o.content;
      if (o.assetId !== undefined && n.type === "image") n.assetId = o.assetId;
      if (o.alt !== undefined && n.type === "image") n.alt = o.alt;
      if (o.hidden) n.hidden = { ...n.hidden, ...o.hidden };
    }
    if (orig.id === c.root) {
      n.style = mergeStyle(n.style, inst.style);
      n.name = inst.name || n.name;
      if (inst.hidden) n.hidden = { ...n.hidden, ...inst.hidden };
    }
    return n as Node;
  });
  return {
    ops: [
      { op: "deleteNode", nodeId: instanceId },
      { op: "insertNodes", parentId: parent, index, nodes },
    ],
    rootId: ids.get(c.root) as string,
  };
}

/** Detaches every instance, then deletes the component: one transaction. */
export function deleteComponentOps(
  doc: ProjectDocument,
  componentId: string,
  newId: () => string,
): Op[] {
  const ops: Op[] = [];
  // Instances inside other components' trees and on pages alike.
  for (const inst of instancesOf(doc, componentId)) {
    const r = detachOps(doc, inst.id, newId);
    if (r) ops.push(...r.ops);
  }
  ops.push({ op: "deleteComponent", componentId });
  return ops;
}
