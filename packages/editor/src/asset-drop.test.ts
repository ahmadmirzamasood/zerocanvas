import type { Rect } from "@zerocanvas/layout";
import { type Asset, childrenOf, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { dropInsertOps, type InsertDropContext, insertDropAt } from "./asset-drop.ts";
import { imageNodeFor } from "./assets.ts";
import { effectiveProp } from "./gestures.ts";
import { parentMap } from "./tree.ts";

const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });

function commit(doc: ProjectDocument, ops: Op[]) {
  expect(ops).toHaveLength(1);
  const result = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!result.ok) throw new Error(result.error.message);
  return result.doc;
}

const ASSET: Asset = {
  id: "asset-1",
  name: "photo.png",
  mime: "image/png",
  bytes: 1000,
  width: 400,
  height: 200,
  key: `assets/${"a".repeat(64)}.png`,
};

/** The landing page: sections stacked in the body; the hero's children made Free on request. */
function setup(freeHero = false) {
  let doc = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = doc.pages[0]?.root as string;
  const sections = childrenOf(doc.nodes[root] as never) as string[];
  const hero = sections[0] as string;
  const kids = childrenOf(doc.nodes[hero] as never) as string[];
  {
    const result = applyTransaction(
      doc,
      [
        { op: "upsertAsset", asset: ASSET },
        ...kids
          .filter(() => freeHero)
          .map(
            (id): Op => ({
              op: "setProp",
              nodeId: id,
              breakpoint: "desktop",
              key: "position",
              value: "absolute",
            }),
          ),
      ],
      { pagesPerProject: 100 },
    );
    if (!result.ok) throw new Error(result.error.message);
    doc = result.doc;
  }
  const boxes = new Map<string, Rect>([[root, r(0, 0, 1200, 1200)]]);
  sections.forEach((id, i) => {
    boxes.set(id, r(0, i * 400, 1200, 400));
    for (const [j, c] of childrenOf(doc.nodes[id] as never).entries())
      boxes.set(c as string, r(300, i * 400 + 60 + j * 80, 600, 60));
  });
  const ctx: InsertDropContext = {
    doc,
    bp: "desktop",
    pageRoot: root,
    parents: parentMap(doc),
    boxes,
    flow: () => "column",
  };
  return { doc, root, sections, hero, kids, ctx };
}

describe("insertDropAt", () => {
  it("drops into a flow container at the index under the pointer, with the insertion line", () => {
    const { hero, ctx } = setup();
    // Between the hero's first child (y 60–120) and second (y 140–200).
    const drop = insertDropAt(ctx, { x: 600, y: 130 });
    expect(drop).toMatchObject({ kind: "flow", parentId: hero, index: 1 });
    expect(drop.kind === "flow" && drop.line).toEqual({ x1: 300, y1: 130, x2: 900, y2: 130 });
  });

  it("drops into a Free container at the pointer, relative to the container", () => {
    const { hero, ctx } = setup(true);
    expect(insertDropAt(ctx, { x: 500, y: 330 })).toEqual({
      kind: "absolute",
      parentId: hero,
      index: 3,
      point: { x: 500, y: 330 },
    });
  });

  it("drops beside a section near its edge, and nowhere outside the page", () => {
    const { root, ctx } = setup();
    expect(insertDropAt(ctx, { x: 600, y: 395 })).toMatchObject({
      kind: "flow",
      parentId: root,
      index: 1,
    });
    expect(insertDropAt(ctx, { x: 600, y: 1300 })).toEqual({ kind: "none" });
  });

  it("skips locked layers: the drop goes to the nearest unlocked container above", () => {
    const { root, hero, ctx } = setup();
    const drop = insertDropAt({ ...ctx, locked: new Set([hero]) }, { x: 600, y: 200 });
    expect(drop).toMatchObject({ kind: "flow", parentId: root });
  });
});

describe("dropInsertOps", () => {
  it("inserts the image at the flow index in one op", () => {
    const { doc, hero, kids, ctx } = setup();
    const node = imageNodeFor(ASSET, "img-1");
    const ops = dropInsertOps(insertDropAt(ctx, { x: 600, y: 130 }), node, "desktop");
    const next = commit(doc, ops);
    expect(childrenOf(next.nodes[hero] as never)).toEqual([kids[0], "img-1", ...kids.slice(1)]);
    expect(
      effectiveProp(next, next.nodes["img-1"] as never, "desktop", "position"),
    ).toBeUndefined();
  });

  it("centres an absolute image on the drop point, at the editing breakpoint", () => {
    const { doc, hero, ctx } = setup(true);
    const node = imageNodeFor(ASSET, "img-1");
    const drop = insertDropAt({ ...ctx, bp: "tablet" }, { x: 500, y: 330 });
    const next = commit(doc, dropInsertOps(drop, node, "tablet"));
    expect(childrenOf(next.nodes[hero] as never).at(-1)).toBe("img-1");
    // 400×200 image, centred on (500, 330) in a hero at (0, 0).
    expect(next.nodes["img-1"]?.style.tablet).toMatchObject({
      position: "absolute",
      left: 300,
      top: 230,
    });
    expect(
      effectiveProp(next, next.nodes["img-1"] as never, "desktop", "position"),
    ).toBeUndefined();
  });

  it("returns no ops when there is nowhere to drop", () => {
    expect(dropInsertOps({ kind: "none" }, imageNodeFor(ASSET, "x"), "desktop")).toEqual([]);
  });
});
