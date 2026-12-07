import type { Rect } from "@zerocanvas/layout";
import { childrenOf, type Node, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import {
  type MarqueeInput,
  marqueeBox,
  marqueeHits,
  marqueeSelection,
  selectAllTargets,
  selectionLevel,
} from "./hit.ts";
import { parentMap } from "./tree.ts";

const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });

function commit(doc: ProjectDocument, ops: Op[]) {
  const result = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!result.ok) throw new Error(result.error.message);
  return result.doc;
}

/**
 * The landing page with frame-local boxes: sections stacked 400 px tall, and the hero's three
 * children side by side inside it.
 */
function setup(ops: (s: { sections: string[]; kids: string[] }) => Op[] = () => []) {
  const base = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = base.pages[0]?.root as string;
  const sections = childrenOf(base.nodes[root] as Node) as string[];
  const hero = sections[0] as string;
  const kids = childrenOf(base.nodes[hero] as Node) as string[];
  const doc = commit(base, ops({ sections, kids }));
  const boxes = new Map<string, Rect>([[root, r(0, 0, 1200, 400 * sections.length)]]);
  for (const [i, id] of sections.entries()) boxes.set(id, r(0, i * 400, 1200, 400));
  for (const [i, id] of kids.entries()) boxes.set(id, r(100 + i * 300, 100, 200, 100));
  const input = (over: Partial<MarqueeInput> = {}): MarqueeInput => ({
    doc,
    parents: parentMap(doc),
    pageRoot: root,
    selection: [],
    boxes,
    bp: "desktop",
    ...over,
  });
  return { doc, root, sections, hero, kids, boxes, input };
}

const hide = (id: string, bp: "desktop" | "tablet" | "mobile"): Op => ({
  op: "setNodeFields",
  nodeId: id,
  fields: { hidden: { [bp]: true } },
});

describe("marqueeBox (the box stays inside one frame)", () => {
  const frame = r(2000, 0, 810, 1000);

  it("turns two world points into a frame-local box, in any drag direction", () => {
    expect(marqueeBox({ x: 2100, y: 50 }, { x: 2300, y: 250 }, frame)).toEqual(
      r(100, 50, 200, 200),
    );
    expect(marqueeBox({ x: 2300, y: 250 }, { x: 2100, y: 50 }, frame)).toEqual(
      r(100, 50, 200, 200),
    );
  });

  it("clips a box that starts outside the frame or runs past its edge", () => {
    // Started on empty canvas to the left and above, ended inside.
    expect(marqueeBox({ x: 1900, y: -100 }, { x: 2100, y: 200 }, frame)).toEqual(r(0, 0, 100, 200));
    // Ran past the right edge.
    expect(marqueeBox({ x: 2700, y: 10 }, { x: 3000, y: 20 }, frame)).toEqual(r(700, 10, 110, 10));
  });

  it("is null when the box doesn't reach the frame", () => {
    expect(marqueeBox({ x: 0, y: 0 }, { x: 1900, y: 500 }, frame)).toBeNull();
  });
});

describe("selectionLevel", () => {
  it("is the page body with nothing or the body selected, else the selection's parent", () => {
    const { input, root, hero, kids } = setup();
    const { parents } = input();
    expect(selectionLevel(parents, root, [])).toBe(root);
    expect(selectionLevel(parents, root, [root])).toBe(root);
    expect(selectionLevel(parents, root, [hero])).toBe(root);
    expect(selectionLevel(parents, root, [kids[0] as string])).toBe(hero);
  });
});

describe("marqueeHits", () => {
  it("picks every layer the box touches, not only the ones it contains", () => {
    const { input, sections } = setup();
    // From inside the hero to just past the top of the second section.
    expect(marqueeHits(input(), r(50, 300, 200, 110))).toEqual(sections.slice(0, 2));
  });

  it("a box inside one layer picks that layer, not its children", () => {
    const { input, hero } = setup();
    expect(marqueeHits(input(), r(120, 120, 50, 50))).toEqual([hero]);
  });

  it("picks at the depth of the current selection", () => {
    const { input, kids } = setup();
    const sel = input({ selection: [kids[0] as string] });
    // Over the second and third hero children only.
    expect(marqueeHits(sel, r(450, 90, 600, 50))).toEqual(kids.slice(1, 3));
    // Over nothing at that depth (the hero's empty left edge): no hits, even though the hero
    // itself is under the box.
    expect(marqueeHits(sel, r(10, 10, 50, 50))).toEqual([]);
  });

  it("returns hits in document order whatever the drag direction", () => {
    const { input, kids } = setup();
    const sel = input({ selection: [kids[2] as string] });
    expect(marqueeHits(sel, r(150, 150, 800, 10))).toEqual(kids);
  });

  it("skips locked layers and everything inside a locked layer", () => {
    const { input, sections, hero, kids } = setup();
    expect(
      marqueeHits(input({ locked: new Set([sections[1] as string]) }), r(0, 0, 1200, 900)),
    ).toEqual([hero, sections[2]]);
    const inLocked = input({ selection: [kids[0] as string], locked: new Set([hero]) });
    expect(marqueeHits(inLocked, r(0, 0, 1200, 400))).toEqual([]);
  });

  it("skips layers hidden on the breakpoint the box is drawn on", () => {
    const { input, kids } = setup(({ kids }) => [hide(kids[1] as string, "desktop")]);
    const sel = input({ selection: [kids[0] as string] });
    expect(marqueeHits(sel, r(0, 0, 1200, 400))).toEqual([kids[0], kids[2]]);
    // Hidden on desktop cascades down to Mobile.
    expect(marqueeHits({ ...sel, bp: "mobile" }, r(0, 0, 1200, 400))).toEqual([kids[0], kids[2]]);
  });

  it("a layer hidden only on Mobile can still be picked on Desktop", () => {
    const { input, kids } = setup(({ kids }) => [hide(kids[1] as string, "mobile")]);
    const sel = input({ selection: [kids[0] as string] });
    expect(marqueeHits(sel, r(0, 0, 1200, 400))).toEqual(kids);
    expect(marqueeHits({ ...sel, bp: "mobile" }, r(0, 0, 1200, 400))).toEqual([kids[0], kids[2]]);
  });

  it("skips layers with no box or an empty box on this breakpoint", () => {
    const { input, kids, boxes } = setup();
    const sized = new Map(boxes);
    sized.set(kids[0] as string, r(100, 100, 0, 100));
    sized.delete(kids[1] as string);
    const sel = input({ selection: [kids[2] as string], boxes: sized });
    expect(marqueeHits(sel, r(0, 0, 1200, 400))).toEqual([kids[2]]);
  });
});

describe("marqueeSelection (Shift adds)", () => {
  it("replaces the selection without Shift", () => {
    expect(marqueeSelection(["a"], ["b", "c"], false, "root")).toEqual(["b", "c"]);
    expect(marqueeSelection(["a"], [], false, "root")).toEqual([]);
  });

  it("adds to the selection with Shift, keeping order and dropping duplicates", () => {
    expect(marqueeSelection(["a", "b"], ["b", "c"], true, "root")).toEqual(["a", "b", "c"]);
  });

  it("drops the page body when adding layers to it", () => {
    expect(marqueeSelection(["root"], ["b"], true, "root")).toEqual(["b"]);
  });
});

describe("selectAllTargets (Mod+A)", () => {
  it("selects the page's top-level layers with nothing or the body selected", () => {
    const { input, sections, root } = setup();
    expect(selectAllTargets(input())).toEqual(sections);
    expect(selectAllTargets(input({ selection: [root] }))).toEqual(sections);
  });

  it("selects every sibling of the selection", () => {
    const { input, kids } = setup();
    expect(selectAllTargets(input({ selection: [kids[1] as string] }))).toEqual(kids);
  });

  it("skips locked and hidden siblings", () => {
    const { input, kids } = setup(({ kids }) => [hide(kids[2] as string, "desktop")]);
    const sel = input({ selection: [kids[0] as string], locked: new Set([kids[1] as string]) });
    expect(selectAllTargets(sel)).toEqual([kids[0]]);
  });
});
