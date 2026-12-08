/**
 * Inline text editing on the canvas (P4B-7), the pure part: what a double-click edits, the
 * text it starts from, the one op that commits it and the draft document the canvas draws
 * while typing. Content isn't per breakpoint, so none of this takes one: an edit on Tablet or
 * Mobile changes the shared content.
 */
import type { InstanceNode, ProjectDocument, TextNode, TextSpan } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { componentOf, setPropValueOps } from "./components.ts";

/** A text layer on the page, or a component's text layer seen through one instance. */
export type TextTarget =
  | { kind: "node"; nodeId: string }
  | { kind: "instance"; instanceId: string; layerId: string };

export const plainText = (spans: readonly TextSpan[]): string => spans.map((s) => s.text).join("");

const sameFormat = (a: TextSpan, b: TextSpan) =>
  Boolean(a.bold) === Boolean(b.bold) &&
  Boolean(a.italic) === Boolean(b.italic) &&
  Boolean(a.underline) === Boolean(b.underline) &&
  a.href === b.href;

/**
 * `spans` with their text replaced by `text`, keeping bold, italic, underline and links on the
 * characters the edit didn't touch. The changed run goes into the span it starts in: typing at
 * the end of a bold word stays bold, as in a text editor.
 */
export function editSpans(spans: readonly TextSpan[], text: string): TextSpan[] {
  const old = plainText(spans);
  if (old === text) return spans.map((s) => ({ ...s }));
  let prefix = 0;
  const max = Math.min(old.length, text.length);
  while (prefix < max && old[prefix] === text[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && old[old.length - 1 - suffix] === text[text.length - 1 - suffix])
    suffix++;
  const inserted = text.slice(prefix, text.length - suffix);
  const cutEnd = old.length - suffix;
  const out: TextSpan[] = [];
  let placed = false;
  let pos = 0;
  for (const [i, s] of spans.entries()) {
    const a = pos;
    const b = pos + s.text.length;
    pos = b;
    let t = s.text.slice(0, Math.max(0, prefix - a));
    if (!placed && ((prefix > a && prefix <= b) || (prefix === 0 && i === 0))) {
      t += inserted;
      placed = true;
    }
    t += s.text.slice(Math.max(0, cutEnd - a));
    out.push({ ...s, text: t });
  }
  if (!placed) out.push({ text: inserted });
  const merged: TextSpan[] = [];
  for (const s of out) {
    if (!s.text) continue;
    const last = merged.at(-1);
    if (last && sameFormat(last, s)) last.text += s.text;
    else merged.push(s);
  }
  return merged;
}

type Resolved =
  | { kind: "node"; node: TextNode }
  | {
      kind: "instance";
      inst: InstanceNode;
      layer: TextNode;
      /** The text property that drives the layer's content, if one does. */
      prop: string | null;
    };

function resolve(doc: ProjectDocument, target: TextTarget): Resolved | null {
  if (target.kind === "node") {
    const node = doc.nodes[target.nodeId];
    return node?.type === "text" ? { kind: "node", node } : null;
  }
  const inst = doc.nodes[target.instanceId];
  const layer = doc.nodes[target.layerId];
  if (inst?.type !== "instance" || layer?.type !== "text") return null;
  const c = doc.components[inst.componentId];
  if (!c || componentOf(doc, layer.id)?.id !== c.id) return null;
  const prop = c.props.find(
    (p) => p.type === "text" && p.target.nodeId === layer.id && p.target.field === "content",
  );
  return { kind: "instance", inst, layer, prop: prop?.name ?? null };
}

/** The content the target shows now (as the canvas draws it), or null if it can't be edited. */
function contentOf(doc: ProjectDocument, r: Resolved): TextSpan[] {
  if (r.kind === "node") return r.node.content;
  if (r.prop !== null) {
    const c = doc.components[r.inst.componentId];
    const value = Object.hasOwn(r.inst.overrides.props, r.prop)
      ? r.inst.overrides.props[r.prop]
      : c?.props.find((p) => p.name === r.prop)?.default;
    return typeof value === "string" ? [{ text: value }] : r.layer.content;
  }
  return r.inst.overrides.nodes[r.layer.id]?.content ?? r.layer.content;
}

/** The plain text the editor starts from, or null when the target can't be edited. */
export function targetText(doc: ProjectDocument, target: TextTarget): string | null {
  const r = resolve(doc, target);
  return r ? plainText(contentOf(doc, r)) : null;
}

/** The override a layer gets inside an instance once its content is `content`. */
function layerOverride(r: Extract<Resolved, { kind: "instance" }>, content: TextSpan[]) {
  const o = { ...(r.inst.overrides.nodes[r.layer.id] ?? {}) };
  // Typing the main component's text back means "no override", like Reset.
  if (JSON.stringify(content) === JSON.stringify(r.layer.content)) delete o.content;
  else o.content = content;
  return Object.keys(o).length ? o : null;
}

/**
 * The one op that commits `text`, or none when nothing changed. A layer exposed as a text
 * property sets that property; any other layer of an instance gets a text override.
 */
export function textEditOps(doc: ProjectDocument, target: TextTarget, text: string): Op[] {
  const r = resolve(doc, target);
  if (!r) return [];
  const current = contentOf(doc, r);
  if (plainText(current) === text) return [];
  if (r.kind === "node")
    return [
      { op: "setNodeFields", nodeId: r.node.id, fields: { content: editSpans(current, text) } },
    ];
  const c = doc.components[r.inst.componentId];
  if (r.prop !== null) return c ? setPropValueOps(c, r.inst, r.prop, text) : [];
  const o = layerOverride(r, editSpans(current, text));
  return [
    o
      ? { op: "setInstanceOverride", nodeId: r.inst.id, kind: "nodes", key: r.layer.id, value: o }
      : { op: "setInstanceOverride", nodeId: r.inst.id, kind: "nodes", key: r.layer.id },
  ];
}

/**
 * The document the canvas draws while typing: the commit applied to a shallow copy, so the
 * frames reflow as the text grows. Unchanged layers keep their identity.
 */
export function withDraftText(
  doc: ProjectDocument,
  target: TextTarget,
  text: string,
): ProjectDocument {
  const r = resolve(doc, target);
  if (!r || plainText(contentOf(doc, r)) === text) return doc;
  if (r.kind === "node")
    return {
      ...doc,
      nodes: { ...doc.nodes, [r.node.id]: { ...r.node, content: editSpans(r.node.content, text) } },
    };
  const overrides = { ...r.inst.overrides };
  const c = doc.components[r.inst.componentId];
  const prop = r.prop === null ? null : c?.props.find((p) => p.name === r.prop);
  if (prop) {
    const props = { ...overrides.props };
    if (text === prop.default) delete props[prop.name];
    else props[prop.name] = text;
    overrides.props = props;
  } else {
    const nodes = { ...overrides.nodes };
    const o = layerOverride(r, editSpans(contentOf(doc, r), text));
    if (o) nodes[r.layer.id] = o;
    else delete nodes[r.layer.id];
    overrides.nodes = nodes;
  }
  return { ...doc, nodes: { ...doc.nodes, [r.inst.id]: { ...r.inst, overrides } } };
}

/**
 * What a double-click edits: the selected text layer when the pointer is on it, or, with an
 * instance selected, the component text layer under the pointer (`instanceLayer`, found in the
 * rendered instance). Anything else (a frame, a layer that isn't selected yet) isn't edited:
 * the double-click drills in instead.
 */
export function textTargetAt(
  doc: ProjectDocument,
  selected: string | null,
  path: readonly string[],
  instanceLayer: string | null,
): TextTarget | null {
  if (!selected || path.at(-1) !== selected) return null;
  const node = doc.nodes[selected];
  if (node?.type === "text") return { kind: "node", nodeId: selected };
  if (node?.type !== "instance" || !instanceLayer) return null;
  const target: TextTarget = { kind: "instance", instanceId: selected, layerId: instanceLayer };
  return resolve(doc, target) ? target : null;
}
