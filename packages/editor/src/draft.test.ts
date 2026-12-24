import { templateDocument, type Variable } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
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

  it("copies only what changes, so a draft costs the same on any page size", () => {
    const other = Object.keys(doc.nodes).find((id) => id !== root) ?? "";
    const draft = draftDocument(doc, [setProp(root, "desktop", "radius", 8)]);
    expect(draft.nodes[root]).not.toBe(doc.nodes[root]);
    expect(draft.nodes[other]).toBe(doc.nodes[other]);
    expect(draft.variables).toEqual(doc.variables);
    expect(draft.pages).toBe(doc.pages);
  });

  it("draws exactly what saving the same ops would give, or nothing", () => {
    const accent = doc.variables.accent as Variable;
    const cases: Op[][] = [
      [setProp(root, "desktop", "fill", { type: "solid", color: "#AABBCC" })],
      [setProp(root, "mobile", "gap", 4), setProp(root, "mobile", "radius", 6)],
      [setProp(root, "desktop", "fill", { type: "solid", color: { var: "accent" } })],
      [setProp(root, "desktop", "fill", { type: "solid", color: { var: "missing" } })],
      [setProp(root, "desktop", "fill", { type: "solid", color: "red" })],
      [{ op: "setNodeFields", nodeId: root, fields: { name: "Renamed" } }],
      [{ op: "setNodeFields", nodeId: root, fields: { tag: "marquee" } }],
      [{ op: "resetProp", nodeId: root, breakpoint: "desktop", key: "fill" }],
      [
        {
          op: "upsertVariable",
          variable: { ...accent, value: { desktop: "#123456" } } as Variable,
        },
      ],
      [{ op: "upsertVariable", variable: { ...accent, value: { desktop: 12 } } as never }],
      [
        {
          op: "deleteNode",
          nodeId: doc.nodes[root]?.type === "frame" ? (doc.nodes[root].children[0] ?? "") : "",
        },
      ],
    ];
    for (const ops of cases) {
      const saved = applyTransaction(doc, ops, { pagesPerProject: 100 });
      const draft = draftDocument(doc, ops);
      if (saved.ok) expect(draft, JSON.stringify(ops)).toEqual(saved.doc);
      else expect(draft, JSON.stringify(ops)).toBe(doc);
    }
  });
});
