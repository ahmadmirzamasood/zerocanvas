import type { Node, ProjectDocument } from "@zerocanvas/model";
import { richDoc } from "@zerocanvas/model/testing";
import { describe, expect, it } from "vitest";
import { DEFAULT_FOCAL, focalAt, focalFromPoint, focalOps } from "./focal.ts";

function doc(style: Node["style"], fit: "crop" | "fill" = "crop"): ProjectDocument {
  const d = richDoc();
  Object.assign(d.nodes.pic as object, { fit, style });
  return d;
}

describe("focalAt", () => {
  it("is the cascaded point on a cropped image, the centre when unset", () => {
    const d = doc({ desktop: { focal: { x: 20, y: 80 } }, mobile: { focal: { x: 90, y: 0 } } });
    const pic = d.nodes.pic as Node;
    expect(focalAt(d, pic, "desktop")).toEqual({ x: 20, y: 80 });
    expect(focalAt(d, pic, "tablet")).toEqual({ x: 20, y: 80 });
    expect(focalAt(d, pic, "mobile")).toEqual({ x: 90, y: 0 });
    const plain = doc({ desktop: {} });
    expect(focalAt(plain, plain.nodes.pic as Node, "desktop")).toEqual(DEFAULT_FOCAL);
  });

  it("is null where there is nothing to crop", () => {
    const d = doc({ desktop: { focal: { x: 20, y: 80 } } }, "fill");
    expect(focalAt(d, d.nodes.pic as Node, "desktop")).toBeNull();
    expect(focalAt(d, d.nodes.title as Node, "desktop")).toBeNull();
  });
});

describe("focalFromPoint", () => {
  const rect = { x: 100, y: 50, width: 200, height: 100 };
  it("is the pointer's place in the box, in whole percent", () => {
    expect(focalFromPoint(rect, { x: 100, y: 50 })).toEqual({ x: 0, y: 0 });
    expect(focalFromPoint(rect, { x: 300, y: 150 })).toEqual({ x: 100, y: 100 });
    expect(focalFromPoint(rect, { x: 151, y: 83.4 })).toEqual({ x: 26, y: 33 });
  });
  it("clamps a pointer outside the box", () => {
    expect(focalFromPoint(rect, { x: -40, y: 400 })).toEqual({ x: 0, y: 100 });
  });
  it("puts an empty box's point in the centre", () => {
    expect(focalFromPoint({ x: 0, y: 0, width: 0, height: 0 }, { x: 5, y: 5 })).toEqual(
      DEFAULT_FOCAL,
    );
  });
});

describe("focalOps", () => {
  it("sets the point at the editing breakpoint only", () => {
    expect(focalOps("pic", "tablet", { x: 10, y: 20 })).toEqual([
      { op: "setProp", nodeId: "pic", breakpoint: "tablet", key: "focal", value: { x: 10, y: 20 } },
    ]);
  });
});
