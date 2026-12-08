import { childrenOf, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { effectiveProp } from "./gestures.ts";
import { createNudgeBurst, NUDGE_BURST_MS, nudgeOps } from "./nudge.ts";
import { parentMap } from "./tree.ts";

function commit(doc: ProjectDocument, ops: Op[]) {
  const result = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!result.ok) throw new Error(result.error.message);
  return result.doc;
}

/** The hero's first two children made absolute; the page's sections stay in flow. */
function setup() {
  const base = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = base.pages[0]?.root as string;
  const sections = childrenOf(base.nodes[root] as never) as string[];
  const hero = sections[0] as string;
  const kids = childrenOf(base.nodes[hero] as never) as string[];
  const abs = (id: string, left: number, top: number): Op[] => [
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "position", value: "absolute" },
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: left },
    { op: "setProp", nodeId: id, breakpoint: "desktop", key: "top", value: top },
  ];
  const doc = commit(base, [
    ...abs(kids[0] as string, 10, 20),
    ...abs(kids[1] as string, 100, 5),
    // The page stacks its sections vertically.
    { op: "setProp", nodeId: root, breakpoint: "desktop", key: "display", value: "stack" },
    { op: "setProp", nodeId: root, breakpoint: "desktop", key: "direction", value: "column" },
  ]);
  return { doc, parents: parentMap(doc), root, sections, kids };
}

describe("nudgeOps", () => {
  it("moves an absolute layer 1 px, or 10 px with Shift, writing only the moved axis", () => {
    const { doc, parents, kids } = setup();
    const id = kids[0] as string;
    expect(nudgeOps({ doc, parents, selection: [id], bp: "desktop" }, "right", false)).toEqual([
      { op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: 11 },
    ]);
    expect(nudgeOps({ doc, parents, selection: [id], bp: "desktop" }, "up", true)).toEqual([
      { op: "setProp", nodeId: id, breakpoint: "desktop", key: "top", value: 10 },
    ]);
    expect(nudgeOps({ doc, parents, selection: [id], bp: "desktop" }, "left", true)).toEqual([
      { op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: 0 },
    ]);
  });

  it("moves every selected absolute layer by the same step", () => {
    const { doc, parents, kids } = setup();
    const ops = nudgeOps(
      { doc, parents, selection: kids.slice(0, 2), bp: "desktop" },
      "down",
      false,
    );
    expect(ops).toEqual([
      { op: "setProp", nodeId: kids[0], breakpoint: "desktop", key: "top", value: 21 },
      { op: "setProp", nodeId: kids[1], breakpoint: "desktop", key: "top", value: 6 },
    ]);
  });

  it("on Tablet writes an override from the cascaded value and leaves Desktop alone", () => {
    const { doc, parents, kids } = setup();
    const id = kids[0] as string;
    const ops = nudgeOps({ doc, parents, selection: [id], bp: "tablet" }, "right", true);
    expect(ops).toEqual([
      { op: "setProp", nodeId: id, breakpoint: "tablet", key: "left", value: 20 },
    ]);
    const after = commit(doc, ops ?? []);
    const node = after.nodes[id] as never;
    expect(effectiveProp(after, node, "desktop", "left")).toBe(10);
    expect(effectiveProp(after, node, "tablet", "left")).toBe(20);
    // Mobile inherits the tablet override; a mobile nudge starts from it.
    expect(
      nudgeOps({ doc: after, parents, selection: [id], bp: "mobile" }, "right", false),
    ).toEqual([{ op: "setProp", nodeId: id, breakpoint: "mobile", key: "left", value: 21 }]);
  });

  it("falls back to the measured offset when the layer has no left/top yet", () => {
    const { doc, parents, kids } = setup();
    const id = kids[0] as string;
    const bare = commit(doc, [{ op: "resetProp", nodeId: id, breakpoint: "desktop", key: "left" }]);
    const hero = parents.get(id) as string;
    const boxes = new Map([
      [hero, { x: 0, y: 100, width: 1200, height: 400 }],
      [id, { x: 42, y: 120, width: 300, height: 40 }],
    ]);
    expect(
      nudgeOps(
        {
          doc: bare,
          parents,
          selection: [id],
          bp: "desktop",
          measure: (n) => boxes.get(n) ?? null,
        },
        "right",
        false,
      ),
    ).toEqual([{ op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: 43 }]);
  });

  it("reorders a flow child along its parent's direction and ignores the other axis", () => {
    const { doc, parents, root, sections } = setup();
    const id = sections[1] as string;
    const ctx = { doc, parents, selection: [id], bp: "desktop" as const };
    expect(nudgeOps(ctx, "up", false)).toEqual([
      { op: "moveNode", nodeId: id, parentId: root, index: 0 },
    ]);
    expect(nudgeOps(ctx, "down", true)).toEqual([
      { op: "moveNode", nodeId: id, parentId: root, index: 2 },
    ]);
    // Across a column, Left/Right have nothing to do.
    expect(nudgeOps(ctx, "left", false)).toBeNull();
    // At the start there's nowhere to go: no ops, but the key is still the nudge's.
    expect(nudgeOps({ ...ctx, selection: [sections[0] as string] }, "up", false)).toEqual([]);
  });

  it("in a row, Left/Right reorder; a stack without a direction is a row", () => {
    const { doc, parents, root, sections } = setup();
    const row = commit(doc, [
      { op: "resetProp", nodeId: root, breakpoint: "desktop", key: "direction" },
    ]);
    const id = sections[1] as string;
    expect(nudgeOps({ doc: row, parents, selection: [id], bp: "desktop" }, "left", false)).toEqual([
      { op: "moveNode", nodeId: id, parentId: root, index: 0 },
    ]);
    expect(nudgeOps({ doc: row, parents, selection: [id], bp: "desktop" }, "up", false)).toBeNull();
  });

  it("does nothing for the page root, an empty selection or mixed flow and absolute layers", () => {
    const { doc, parents, root, sections, kids } = setup();
    const ctx = { doc, parents, bp: "desktop" as const, pageRoot: root };
    expect(nudgeOps({ ...ctx, selection: [] }, "up", false)).toBeNull();
    expect(nudgeOps({ ...ctx, selection: [root] }, "up", false)).toBeNull();
    expect(
      nudgeOps({ ...ctx, selection: [kids[0] as string, sections[1] as string] }, "up", false),
    ).toBeNull();
    // Several flow children: reordering many at once isn't a nudge.
    expect(nudgeOps({ ...ctx, selection: sections.slice(0, 2) }, "up", false)).toBeNull();
  });
});

describe("createNudgeBurst", () => {
  it("keeps one group while the same layers keep moving, and starts a new one otherwise", () => {
    let now = 0;
    const burst = createNudgeBurst(() => now);
    const a = burst("desktop:a");
    now += 200;
    expect(burst("desktop:a")).toBe(a);
    now += NUDGE_BURST_MS - 1;
    expect(burst("desktop:a")).toBe(a);
    // A pause ends the burst.
    now += NUDGE_BURST_MS + 1;
    const b = burst("desktop:a");
    expect(b).not.toBe(a);
    // Another selection or breakpoint is another burst.
    const c = burst("desktop:b");
    expect(c).not.toBe(b);
    expect(burst("tablet:b")).not.toBe(c);
  });
});
