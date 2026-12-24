import { templateDocument } from "@zerocanvas/model";
import { describe, expect, it } from "vitest";
import { draftDocument } from "./draft.ts";
import { setProp } from "./inspector/model.ts";

const doc = templateDocument("landing", {
  projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  framework: "nextjs",
});
const root = doc.pages[0]?.root ?? "";

describe("draft document", () => {
  it("has the unsaved value and leaves the document alone", () => {
    const before = structuredClone(doc);
    const draft = draftDocument(doc, [setProp(root, "tablet", "radius", 24)]);
    expect(draft.nodes[root]?.style.tablet?.radius).toBe(24);
    expect(doc).toEqual(before);
  });

  it("ignores a value that couldn't be saved, and a layer that is gone", () => {
    expect(draftDocument(doc, [setProp(root, "desktop", "fontSize", 5000)])).toBe(doc);
    expect(draftDocument(doc, [setProp("gone", "desktop", "radius", 4)])).toBe(doc);
  });
});
