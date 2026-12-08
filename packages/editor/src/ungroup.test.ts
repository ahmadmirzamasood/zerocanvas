import type { Rect } from "@zerocanvas/layout";
import { type Node, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { groupIntoStackOps } from "./auto-layout.ts";
import { createComponentOps } from "./components.ts";
import { createNodes } from "./insert.ts";
import { parentMap } from "./tree.ts";
import { ungroupable, ungroupLosses, ungroupOps } from "./ungroup.ts";

const LIMITS = { pagesPerProject: 100 };

function run(doc: ProjectDocument, ops: Op[]) {
  const r = applyTransaction(doc, ops, LIMITS);
  if (!r.ok) throw new Error(r.error.message);
  return r;
}

function counter(prefix: string) {
  let i = 0;
  return () => `${prefix}${(i++).toString(16).padStart(4, "0")}-0000-7000-8000-000000000000`;
}

const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const kids = (doc: ProjectDocument, id: string) =>
  (doc.nodes[id] as { children: string[] }).children;

/**
 * The landing page with a styled stack between the first two sections: fill, border, shadow,
 * padding, an animation, a Tablet override and three children.
 */
function styledStack() {
  const base = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = base.pages[0]?.root as string;
  const id = counter("0190cccc-");
  const stack = createNodes("stack", id)[0] as Node & { children: string[] };
  stack.name = "Card row";
  stack.style = {
    desktop: {
      ...stack.style.desktop,
      direction: "row",
      gap: 12,
      fill: { type: "solid", color: "#ffeecc" },
      border: {
        width: 1,
        color: "#000000",
        style: "solid",
        sides: { top: true, right: true, bottom: true, left: true },
      },
      shadows: [{ x: 0, y: 2, blur: 4, spread: 0, color: "#00000033", inset: false }],
      padding: { top: 8, right: 8, bottom: 8, left: 8 },
    },
    tablet: { direction: "column" },
  };
  stack.animation = {
    trigger: "load",
    from: { opacity: 0 },
    duration: 400,
    delay: 0,
    easing: "ease",
    once: true,
    disabledOn: [],
  };
  const children = ["A", "B", "C"].map((name) => {
    const n = createNodes("text", id)[0] as Node;
    n.name = name;
    return n;
  });
  stack.children = children.map((c) => c.id);
  const doc = run(base, [
    { op: "insertNodes", parentId: root, index: 1, nodes: [stack, ...children] },
  ]).doc;
  return { doc, root, stack: stack.id, children: stack.children };
}

describe("ungroupable", () => {
  it("is a frame with children, below the page root, that isn't a component main", () => {
    const s = styledStack();
    const parents = parentMap(s.doc);
    expect(ungroupable(s.doc, parents, s.stack)).toEqual({
      parentId: s.root,
      index: 1,
      children: s.children,
    });
    // The page root, a text layer and an empty frame can't be ungrouped.
    expect(ungroupable(s.doc, parents, s.root)).toBeNull();
    expect(ungroupable(s.doc, parents, s.children[0] as string)).toBeNull();
    const empty = run(s.doc, [
      { op: "deleteNode", nodeId: s.children[0] as string },
      { op: "deleteNode", nodeId: s.children[1] as string },
      { op: "deleteNode", nodeId: s.children[2] as string },
    ]).doc;
    expect(ungroupable(empty, parentMap(empty), s.stack)).toBeNull();
  });

  it("refuses instances and component mains", () => {
    const s = styledStack();
    const made = createComponentOps(s.doc, s.stack, { component: "cmp", instance: "inst" });
    if (!made.ok) throw new Error(made.message);
    const doc = run(s.doc, made.ops).doc;
    const parents = parentMap(doc);
    expect(ungroupable(doc, parents, "inst")).toBeNull();
    // The old stack is now the component's root (its main).
    expect(ungroupable(doc, parents, s.stack)).toBeNull();
    expect(ungroupOps(doc, s.stack, "desktop")).toBeNull();
  });
});

describe("ungroupLosses", () => {
  it("lists what the stack carries that ungrouping drops", () => {
    const s = styledStack();
    expect(ungroupLosses(s.doc, s.stack)).toEqual([
      "fill",
      "border",
      "shadow",
      "padding",
      "animation",
      "overrides",
    ]);
  });

  it("is empty for a plain stack made by Group into stack", () => {
    const doc0 = templateDocument("landing", {
      projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      framework: "nextjs",
    });
    const root = doc0.pages[0]?.root as string;
    const sections = kids(doc0, root);
    const boxes = new Map<string, Rect>([[root, r(0, 0, 1200, 900)]]);
    for (const [i, s] of sections.entries()) boxes.set(s, r(0, i * 300, 1200, 300));
    const g = groupIntoStackOps(
      doc0,
      [sections[1] as string, sections[2] as string],
      "desktop",
      (id) => boxes.get(id) ?? null,
      counter("0190dddd-"),
    );
    const doc = run(doc0, g?.ops as Op[]).doc;
    expect(ungroupLosses(doc, g?.stackId as string)).toEqual([]);
  });

  it("ignores zero padding, a zero-width border and empty shadows", () => {
    const s = styledStack();
    const doc = run(s.doc, [
      { op: "resetProp", nodeId: s.stack, breakpoint: "desktop", key: "fill" },
      {
        op: "setProp",
        nodeId: s.stack,
        breakpoint: "desktop",
        key: "padding",
        value: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      {
        op: "setProp",
        nodeId: s.stack,
        breakpoint: "desktop",
        key: "border",
        value: {
          width: 0,
          color: "#000000",
          style: "solid",
          sides: { top: true, right: true, bottom: true, left: true },
        },
      },
      { op: "setProp", nodeId: s.stack, breakpoint: "desktop", key: "shadows", value: [] },
      { op: "setNodeFields", nodeId: s.stack, fields: { animation: null } },
      { op: "resetProp", nodeId: s.stack, breakpoint: "tablet", key: "direction" },
    ]).doc;
    expect(ungroupLosses(doc, s.stack)).toEqual([]);
  });

  it("counts a layer hidden on a breakpoint as an override", () => {
    const s = styledStack();
    const doc = run(s.doc, [
      { op: "resetProp", nodeId: s.stack, breakpoint: "tablet", key: "direction" },
      { op: "setNodeFields", nodeId: s.stack, fields: { hidden: { mobile: true } } },
    ]).doc;
    expect(ungroupLosses(doc, s.stack)).toContain("overrides");
  });
});

describe("ungroupOps", () => {
  it("replaces the stack with its children at its own index, in order", () => {
    const s = styledStack();
    const before = kids(s.doc, s.root);
    const out = ungroupOps(s.doc, s.stack, "desktop");
    expect(out?.children).toEqual(s.children);
    const doc = run(s.doc, out?.ops as Op[]).doc;
    expect(doc.nodes[s.stack]).toBeUndefined();
    expect(kids(doc, s.root)).toEqual([
      before[0],
      ...s.children,
      ...before.slice(2), // the stack was at index 1
    ]);
    for (const c of s.children) expect(doc.nodes[c]).toEqual(s.doc.nodes[c]);
  });

  it("undoes exactly: the stack's id, props, overrides, animation and children's order", () => {
    const s = styledStack();
    const out = ungroupOps(s.doc, s.stack, "desktop");
    const done = run(s.doc, out?.ops as Op[]);
    const undone = run(done.doc, done.inverse).doc;
    expect(undone).toEqual(s.doc);
    // Redo (the inverse of the undo) ungroups again.
    const redo = run(undone, run(done.doc, done.inverse).inverse).doc;
    expect(redo).toEqual(done.doc);
  });

  it("undoes Group into stack: grouping then ungrouping flow sections is a no-op", () => {
    const doc0 = templateDocument("landing", {
      projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      framework: "nextjs",
    });
    const root = doc0.pages[0]?.root as string;
    const sections = kids(doc0, root);
    const boxes = new Map<string, Rect>([[root, r(0, 0, 1200, 900)]]);
    for (const [i, s] of sections.entries()) boxes.set(s, r(0, i * 300, 1200, 300));
    const g = groupIntoStackOps(
      doc0,
      [sections[1] as string, sections[2] as string],
      "desktop",
      (id) => boxes.get(id) ?? null,
      counter("0190eeee-"),
    );
    const grouped = run(doc0, g?.ops as Op[]).doc;
    const u = ungroupOps(grouped, g?.stackId as string, "desktop");
    expect(run(grouped, u?.ops as Op[]).doc).toEqual(doc0);
  });

  it("keeps an absolute stack's children where they are, absolute in the parent", () => {
    const s = styledStack();
    const doc = run(s.doc, [
      { op: "setProp", nodeId: s.stack, breakpoint: "tablet", key: "position", value: "absolute" },
      { op: "setProp", nodeId: s.stack, breakpoint: "tablet", key: "left", value: 40 },
      { op: "setProp", nodeId: s.stack, breakpoint: "tablet", key: "top", value: 100 },
    ]).doc;
    const boxes = new Map<string, Rect>([
      [s.root, r(10, 20, 768, 2000)],
      [s.children[0] as string, r(58, 128, 80, 20)],
      [s.children[1] as string, r(58, 160, 80, 20)],
      [s.children[2] as string, r(58, 192, 80, 20)],
    ]);
    const out = ungroupOps(doc, s.stack, "tablet", (id) => boxes.get(id) ?? null);
    const after = run(doc, out?.ops as Op[]).doc;
    for (const [i, c] of s.children.entries()) {
      expect(after.nodes[c]?.style.tablet).toEqual({
        position: "absolute",
        left: 48,
        top: 108 + i * 32,
      });
      // Desktop, where the stack wasn't absolute, is untouched.
      expect(after.nodes[c]?.style.desktop).toEqual(doc.nodes[c]?.style.desktop);
    }
    // Still exactly undoable.
    const done = run(doc, out?.ops as Op[]);
    expect(run(done.doc, done.inverse).doc).toEqual(doc);
  });

  it("can't place an absolute stack's children without their boxes", () => {
    const s = styledStack();
    const doc = run(s.doc, [
      { op: "setProp", nodeId: s.stack, breakpoint: "desktop", key: "position", value: "absolute" },
    ]).doc;
    expect(ungroupOps(doc, s.stack, "desktop")).toBeNull();
    expect(ungroupOps(doc, s.stack, "desktop", () => null)).toBeNull();
  });
});
