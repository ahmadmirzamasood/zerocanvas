/**
 * Ids that name something every object has (`constructor`, `toString`, …). They are valid ids by
 * shape, so an op can carry one, and a plain `map[id]` finds the inherited value. No op may treat
 * that as a thing in the project, and none may change the shared built-in objects: one server
 * process holds many projects.
 */
import {
  type Asset,
  type Component,
  type Node,
  type Page,
  type ProjectDocument,
  type Variable,
  validateDocument,
} from "@zerocanvas/model";
import { kitchenSink } from "@zerocanvas/model/testing";
import { afterEach, describe, expect, it } from "vitest";
import { applyDraft, applyTransaction } from "./apply.ts";
import { deleteVariableOps, detachFontOps, detachOps, variantKey } from "./detach.ts";
import { diffOps } from "./diff.ts";
import { duplicateOps, parentsOf } from "./duplicate.ts";
import { canonical } from "./testing.ts";

const NAMES = ["constructor", "toString", "hasOwnProperty", "__proto__"] as const;
const limits = { pagesPerProject: 5 };

const BUILTINS: Record<string, object> = {
  Object,
  "Object.prototype": Object.prototype,
  toString: Object.prototype.toString,
  hasOwnProperty: Object.prototype.hasOwnProperty,
};
const contents = (o: object) => new Map(Reflect.ownKeys(o).map((k) => [k, Reflect.get(o, k)]));
const clean = new Map(Object.entries(BUILTINS).map(([name, o]) => [name, contents(o)]));

afterEach(() => {
  const changed: string[] = [];
  for (const [name, o] of Object.entries(BUILTINS)) {
    const before = clean.get(name) as Map<PropertyKey, unknown>;
    for (const k of Reflect.ownKeys(o)) {
      if (before.has(k) && before.get(k) === Reflect.get(o, k)) continue;
      changed.push(`${name}.${String(k)}`);
      // Put it back first, or one failure would break every test after it.
      if (before.has(k)) Reflect.set(o, k, before.get(k));
      else Reflect.deleteProperty(o, k);
    }
  }
  expect(changed, "built-in objects changed").toEqual([]);
});

const text = (id: string): Node => ({
  id,
  type: "text",
  name: "",
  tag: "p",
  style: { desktop: {} },
  content: [{ text: "Hi" }],
});
const frame = (id: string, children: string[] = []): Node => ({
  id,
  type: "frame",
  name: "",
  tag: "div",
  style: { desktop: {} },
  children,
});
const page = (id: string, root: string): Page => ({
  id,
  name: "New",
  path: "/new",
  seo: { title: "", description: "", ogImage: null, noindex: false },
  root,
});
const component = (id: string, root: string): Component => ({
  id,
  name: "Fresh",
  root,
  props: [],
  variantProps: [],
  variants: {},
});
const variable = (id: string): Variable => ({
  id,
  name: "Fresh",
  group: "",
  cssName: "--fresh",
  type: "color",
  value: { desktop: "#112233" },
});
const asset = (id: string): Asset => ({
  id,
  name: "fresh.png",
  mime: "image/png",
  width: 1,
  height: 1,
  bytes: 1,
  key: `assets/${"0".repeat(64)}.png`,
});

/** Every op that names an existing thing, naming `id` instead. */
const lookups: Record<string, (id: string) => unknown> = {
  "insertNodes parentId": (id) => ({
    op: "insertNodes",
    parentId: id,
    index: 0,
    nodes: [text("n1")],
  }),
  deleteNode: (id) => ({ op: "deleteNode", nodeId: id }),
  "moveNode nodeId": (id) => ({ op: "moveNode", nodeId: id, parentId: "hero", index: 0 }),
  "moveNode parentId": (id) => ({ op: "moveNode", nodeId: "title", parentId: id, index: 0 }),
  setProp: (id) => ({ op: "setProp", nodeId: id, breakpoint: "desktop", key: "gap", value: 8 }),
  resetProp: (id) => ({ op: "resetProp", nodeId: id, breakpoint: "desktop", key: "gap" }),
  setNodeFields: (id) => ({ op: "setNodeFields", nodeId: id, fields: { name: "x" } }),
  "setInstanceOverride nodeId": (id) => ({
    op: "setInstanceOverride",
    nodeId: id,
    kind: "props",
    key: "title",
    value: "x",
  }),
  deletePage: (id) => ({ op: "deletePage", pageId: id }),
  updatePage: (id) => ({ op: "updatePage", pageId: id, fields: { name: "x" } }),
  movePage: (id) => ({ op: "movePage", pageId: id, index: 0 }),
  deleteVariable: (id) => ({ op: "deleteVariable", variableId: id }),
  "updateComponent variants": (id) => ({
    op: "updateComponent",
    componentId: id,
    fields: { variants: {} },
  }),
  "updateComponent props": (id) => ({
    op: "updateComponent",
    componentId: id,
    fields: { props: [], variantProps: [] },
  }),
  deleteComponent: (id) => ({ op: "deleteComponent", componentId: id }),
  deleteAsset: (id) => ({ op: "deleteAsset", assetId: id }),
};

/** Every op that adds a thing, giving it `id`. */
const additions: Record<string, (id: string) => unknown> = {
  "insertNodes root": (id) => ({
    op: "insertNodes",
    parentId: "hero",
    index: 0,
    nodes: [text(id)],
  }),
  "insertNodes child": (id) => ({
    op: "insertNodes",
    parentId: "hero",
    index: 0,
    nodes: [frame("f1", [id]), text(id)],
  }),
  "addPage id": (id) => ({ op: "addPage", index: 0, page: page(id, "r1"), nodes: [frame("r1")] }),
  "addPage root": (id) => ({ op: "addPage", index: 0, page: page("p9", id), nodes: [frame(id)] }),
  "addComponent id": (id) => ({
    op: "addComponent",
    component: component(id, "r1"),
    nodes: [frame("r1")],
  }),
  "addComponent root": (id) => ({
    op: "addComponent",
    component: component("c9", id),
    nodes: [frame(id)],
  }),
  upsertVariable: (id) => ({ op: "upsertVariable", variable: variable(id) }),
  upsertAsset: (id) => ({ op: "upsertAsset", asset: asset(id) }),
};

/** Ops whose payload refers to something that isn't there. */
const references: Record<string, (id: string) => unknown> = {
  "a child that isn't in the subtree": (id) => ({
    op: "insertNodes",
    parentId: "hero",
    index: 0,
    nodes: [frame("f1", [id])],
  }),
  "an image's asset": (id) => ({
    op: "setNodeFields",
    nodeId: "pic",
    fields: { assetId: id },
  }),
  "a fill's asset": (id) => ({
    op: "setProp",
    nodeId: "hero",
    breakpoint: "desktop",
    key: "fill",
    value: { type: "image", assetId: id, fit: "fill" },
  }),
  "a page's social image": (id) => ({
    op: "updatePage",
    pageId: kitchenSink().pages[0]?.id,
    fields: { seo: { title: "", description: "", ogImage: id, noindex: false } },
  }),
  "a variable": (id) => ({
    op: "setProp",
    nodeId: "hero",
    breakpoint: "desktop",
    key: "gap",
    value: { var: id },
  }),
  "an instance's component": (id) => ({
    op: "insertNodes",
    parentId: "hero",
    index: 0,
    nodes: [
      {
        id: "i1",
        type: "instance",
        name: "",
        tag: "div",
        style: { desktop: {} },
        componentId: id,
        overrides: { variant: {}, props: {}, nodes: {} },
      },
    ],
  }),
  "a variant prop override": (id) => ({
    op: "setInstanceOverride",
    nodeId: "card",
    kind: "variant",
    key: id,
    value: "x",
  }),
  "a prop override": (id) => ({
    op: "setInstanceOverride",
    nodeId: "card",
    kind: "props",
    key: id,
    value: "x",
  }),
  "a layer override": (id) => ({
    op: "setInstanceOverride",
    nodeId: "card",
    kind: "nodes",
    key: id,
    value: { alt: "x" },
  }),
};

const each = (ops: Record<string, (id: string) => unknown>) =>
  Object.entries(ops).flatMap(([label, make]) =>
    NAMES.map((name) => [label, name, make(name)] as const),
  );

/** The op is refused with `codes`, and the next op in the process still works. */
function expectRefused(op: unknown, codes: string[]) {
  const doc = kitchenSink();
  const before = canonical(doc);
  const r = applyTransaction(doc, [op], limits);
  expect(r.ok ? "ok" : r.error.code).toBeOneOf(codes);
  expect(canonical(doc)).toBe(before);
  expect(applyDraft(doc, [op], limits)).toBeNull();
  expect(canonical(doc)).toBe(before);
  const next = applyTransaction(kitchenSink(), [lookups.setNodeFields?.("title")], limits);
  expect(next.ok ? "ok" : next.error.message).toBe("ok");
}

describe("ids that name a built-in property", () => {
  it.each(each(lookups))("%s: %s is not found", (_label, _name, op) => {
    expectRefused(op, ["NOT_FOUND"]);
  });

  it.each(each(additions))("%s: %s can't be a new id", (_label, name, op) => {
    expectRefused(op, ["INVALID_OP"]);
    const r = applyTransaction(kitchenSink(), [op], limits);
    expect(!r.ok && r.error.message).toContain(`"${name}" can't be used as an id`);
  });

  it.each(each(references))("%s: %s is refused", (_label, _name, op) => {
    expectRefused(op, ["INVALID_OP", "INVALID_DOCUMENT"]);
  });
});

/** A valid project that already has such ids: variables, assets and pages could get them. */
function withBuiltinIds(id: string): ProjectDocument {
  const doc = kitchenSink();
  doc.variables[id] = variable(id);
  doc.assets[id] = asset(id);
  doc.nodes.r1 = frame("r1");
  doc.pages.push(page(id, "r1"));
  const r = validateDocument(doc);
  if (!r.ok) throw new Error(r.issues[0]?.message);
  return r.doc;
}

describe.each(["constructor", "toString", "hasOwnProperty"])("a project that has %s", (id) => {
  it("can still change and delete it, with undo for the change", () => {
    const doc = withBuiltinIds(id);
    const changed = applyTransaction(
      doc,
      [
        { op: "upsertVariable", variable: { ...variable(id), name: "Renamed" } },
        { op: "upsertAsset", asset: { ...asset(id), name: "renamed.png" } },
        { op: "updatePage", pageId: id, fields: { name: "Renamed" } },
      ],
      limits,
    );
    if (!changed.ok) throw new Error(changed.error.message);
    expect(changed.doc.variables[id]?.name).toBe("Renamed");
    const undone = applyTransaction(changed.doc, changed.inverse, limits);
    expect(undone.ok && canonical(undone.doc)).toBe(canonical(doc));
    const gone = applyTransaction(
      doc,
      [
        { op: "deleteVariable", variableId: id },
        { op: "deleteAsset", assetId: id },
        { op: "deletePage", pageId: id },
      ],
      limits,
    );
    expect(gone.ok && canonical(gone.doc)).toBe(canonical(kitchenSink()));
  });

  it("can be restored to a revision without it", () => {
    const from = withBuiltinIds(id);
    // A layer and a component too: the restore must not see them in `to` either.
    from.nodes[id] = text(id);
    (from.nodes.hero as { children: string[] }).children.push(id);
    from.nodes.r2 = frame("r2");
    from.components[id] = component(id, "r2");
    expect(validateDocument(from).ok).toBe(true);
    const r = applyTransaction(from, diffOps(from, kitchenSink()), limits);
    expect(r.ok ? canonical(r.doc) : r.error.message).toBe(canonical(kitchenSink()));
  });
});

describe("helpers given a built-in name", () => {
  it.each(NAMES)("%s: there is nothing to detach or duplicate", (id) => {
    const doc = kitchenSink();
    expect(detachFontOps(doc, id, "desktop")).toEqual([]);
    expect(deleteVariableOps(doc, id)).toEqual([]);
    expect(detachOps(doc, id, () => "new")).toBeNull();
    expect(
      duplicateOps(doc, new Map([...parentsOf(doc), [id, "hero"]]), [id], () => "new"),
    ).toEqual({ ops: [], copies: [] });
  });

  it("a variant prop called like one falls back to its default", () => {
    const c = {
      ...component("c9", "r1"),
      variantProps: [{ name: "constructor", values: ["a", "b"], default: "b" }],
    };
    expect(variantKey(c, {})).toBe("constructor=b");
    expect(variantKey(c, { constructor: "a" } as never)).toBe("constructor=a");
  });
});
