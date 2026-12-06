import type { Rect } from "@zerocanvas/layout";
import { childrenOf, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { alignOps, alignState, distributeOps } from "./align.ts";
import { effectiveProp } from "./gestures.ts";
import { parentMap } from "./tree.ts";

const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });

function commit(doc: ProjectDocument, ops: Op[]) {
  const result = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!result.ok) throw new Error(result.error.message);
  return result.doc;
}

/** The hero's three children, made absolute, with boxes the editor would measure. */
function setup() {
  const base = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = base.pages[0]?.root as string;
  const hero = childrenOf(base.nodes[root] as never)[0] as string;
  const kids = childrenOf(base.nodes[hero] as never) as string[];
  const abs = (id: string, left: number, top: number): Op[] => [
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "position", value: "absolute" },
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: left },
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "top", value: top },
  ];
  const doc = commit(base, [
    ...abs(kids[0] as string, 10, 20),
    ...abs(kids[1] as string, 100, 5),
    ...abs(kids[2] as string, 60, 70),
  ]);
  // Hero at (0, 100) in world space; children at their offsets.
  const boxes = new Map<string, Rect>([
    [hero, r(0, 100, 1200, 400)],
    [kids[0] as string, r(10, 120, 300, 40)],
    [kids[1] as string, r(100, 105, 500, 20)],
    [kids[2] as string, r(60, 170, 120, 40)],
  ]);
  return { doc, root, hero, kids, measure: (id: string) => boxes.get(id) ?? null };
}

describe("alignState", () => {
  it("absolute layers in one parent can be aligned; three can be distributed", () => {
    const { doc, root, hero, kids } = setup();
    const s = alignState(doc, parentMap(doc), kids, "desktop", root);
    expect(s).toEqual({ kind: "absolute", ids: kids, parentId: hero, canDistribute: true });
    const two = alignState(doc, parentMap(doc), kids.slice(0, 2), "desktop", root);
    expect(two.kind === "absolute" && two.canDistribute).toBe(false);
  });

  it("flow children point at their container; the page root is ignored", () => {
    const { doc, root, hero } = setup();
    const sections = childrenOf(doc.nodes[root] as never) as string[];
    expect(alignState(doc, parentMap(doc), sections, "desktop", root)).toEqual({
      kind: "flow",
      parentId: root,
    });
    expect(alignState(doc, parentMap(doc), [root], "desktop", root)).toEqual({ kind: "none" });
    expect(hero).toBeTruthy();
  });

  it("absolute layers in different containers can't be aligned together", () => {
    const { doc, root, kids } = setup();
    const sections = childrenOf(doc.nodes[root] as never) as string[];
    const other = childrenOf(doc.nodes[sections[1] as string] as never)[0] as string;
    const moved = commit(doc, [
      { op: "setProp", nodeId: other, breakpoint: "desktop", key: "position", value: "absolute" },
    ]);
    expect(
      alignState(moved, parentMap(moved), [kids[0] as string, other], "desktop", root),
    ).toEqual({
      kind: "mixed",
    });
  });
});

describe("alignOps", () => {
  it("aligns to the selection's bounds, writing only the aligned axis, in one transaction", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(doc, parentMap(doc), kids, "desktop", root);
    const ops = alignOps(state, "desktop", measure, "left") as Op[];
    expect(ops.every((o) => o.op === "setProp" && o.key === "left")).toBe(true);
    const next = commit(doc, ops);
    for (const id of kids)
      expect(effectiveProp(next, next.nodes[id] as never, "desktop", "left")).toBe(10);
    expect(effectiveProp(next, next.nodes[kids[1] as string] as never, "desktop", "top")).toBe(5);
  });

  it("aligns one layer to its parent", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(doc, parentMap(doc), [kids[0] as string], "desktop", root);
    const next = commit(doc, alignOps(state, "desktop", measure, "center") as Op[]);
    expect(effectiveProp(next, next.nodes[kids[0] as string] as never, "desktop", "left")).toBe(
      450,
    );
    const bottom = commit(doc, alignOps(state, "desktop", measure, "bottom") as Op[]);
    expect(effectiveProp(bottom, bottom.nodes[kids[0] as string] as never, "desktop", "top")).toBe(
      360,
    );
  });

  it("on tablet only overrides tablet", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(doc, parentMap(doc), kids, "tablet", root);
    const next = commit(doc, alignOps(state, "tablet", measure, "top") as Op[]);
    const n = next.nodes[kids[0] as string];
    expect(n?.style.desktop.top).toBe(20);
    expect(n?.style.tablet?.top).toBe(5);
    expect(n?.style.tablet?.left).toBeUndefined();
  });

  it("returns no ops when nothing moves, and null for flow layers", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(
      doc,
      parentMap(doc),
      [kids[1] as string, kids[1] as string],
      "desktop",
      root,
    );
    expect(alignOps(state, "desktop", measure, "top")).toEqual([]);
    const flow = alignState(
      doc,
      parentMap(doc),
      childrenOf(doc.nodes[root] as never) as string[],
      "desktop",
      root,
    );
    expect(alignOps(flow, "desktop", measure, "left")).toBeNull();
  });
});

describe("distributeOps", () => {
  it("evens out the horizontal gaps", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(doc, parentMap(doc), kids, "desktop", root);
    // x: 10 (w300), 60 (w120), 100 (w500): span 590, sizes 920 → gap -165.
    const next = commit(doc, distributeOps(state, "desktop", measure, "horizontal") as Op[]);
    const left = (i: number) =>
      effectiveProp(next, next.nodes[kids[i] as string] as never, "desktop", "left");
    expect([left(0), left(2), left(1)]).toEqual([10, 145, 100]);
  });

  it("needs three layers", () => {
    const { doc, root, kids, measure } = setup();
    const state = alignState(doc, parentMap(doc), kids.slice(0, 2), "desktop", root);
    expect(distributeOps(state, "desktop", measure, "vertical")).toBeNull();
  });
});
