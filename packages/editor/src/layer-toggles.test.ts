import { childrenOf, type Node, type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { hideToggleOps, lockToggle } from "./layer-toggles.ts";
import { hiddenAt } from "./tree.ts";

function setup() {
  const doc = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const root = doc.pages[0]?.root as string;
  const sections = childrenOf(doc.nodes[root] as Node) as string[];
  return { doc, root, sections };
}

function apply(doc: ProjectDocument, ops: Op[]): ProjectDocument {
  const r = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!r.ok) throw new Error(r.error.message);
  return r.doc;
}

const hidden = (doc: ProjectDocument, id: string, bp: "desktop" | "tablet" | "mobile") =>
  hiddenAt(doc, doc.nodes[id] as Node, bp);

describe("hide on the editing breakpoint (Mod+Shift+H)", () => {
  it("hides a layer on that breakpoint, keeping its other settings, and shows it again", () => {
    const { doc, sections } = setup();
    const id = sections[1] as string;
    const withMobile = apply(doc, [
      { op: "setNodeFields", nodeId: id, fields: { hidden: { mobile: false } } },
    ]);
    const ops = hideToggleOps(withMobile, [id], "tablet", null);
    expect(ops).toEqual([
      { op: "setNodeFields", nodeId: id, fields: { hidden: { mobile: false, tablet: true } } },
    ]);
    const hid = apply(withMobile, ops ?? []);
    expect(hidden(hid, id, "desktop")).toBe(false);
    expect(hidden(hid, id, "tablet")).toBe(true);
    expect(hidden(hid, id, "mobile")).toBe(false);
    const shown = apply(hid, hideToggleOps(hid, [id], "tablet", null) ?? []);
    expect(hidden(shown, id, "tablet")).toBe(false);
  });

  it("shows on Tablet a layer hidden from Desktop down", () => {
    const { doc, sections } = setup();
    const id = sections[0] as string;
    const hid = apply(doc, [
      { op: "setNodeFields", nodeId: id, fields: { hidden: { desktop: true } } },
    ]);
    expect(hidden(hid, id, "tablet")).toBe(true);
    const shown = apply(hid, hideToggleOps(hid, [id], "tablet", null) ?? []);
    expect(hidden(shown, id, "desktop")).toBe(true);
    expect(hidden(shown, id, "tablet")).toBe(false);
  });

  it("hides every selected layer when any is shown, and only writes the ones that change", () => {
    const { doc, sections } = setup();
    const [a, b] = sections as [string, string];
    const oneHidden = apply(doc, [
      { op: "setNodeFields", nodeId: a, fields: { hidden: { desktop: true } } },
    ]);
    expect(hideToggleOps(oneHidden, [a, b], "desktop", null)).toEqual([
      { op: "setNodeFields", nodeId: b, fields: { hidden: { desktop: true } } },
    ]);
    const both = apply(oneHidden, hideToggleOps(oneHidden, [a, b], "desktop", null) ?? []);
    // All hidden: the shortcut shows them all.
    expect(hideToggleOps(both, [a, b], "desktop", null)).toEqual([
      { op: "setNodeFields", nodeId: a, fields: { hidden: { desktop: false } } },
      { op: "setNodeFields", nodeId: b, fields: { hidden: { desktop: false } } },
    ]);
  });

  it("never hides the page itself, and does nothing without a layer", () => {
    const { doc, root, sections } = setup();
    expect(hideToggleOps(doc, [root], "desktop", root)).toBeNull();
    expect(hideToggleOps(doc, [], "desktop", root)).toBeNull();
    expect(hideToggleOps(doc, ["missing"], "desktop", root)).toBeNull();
    expect(hideToggleOps(doc, [root, sections[0] as string], "desktop", root)).toEqual([
      { op: "setNodeFields", nodeId: sections[0], fields: { hidden: { desktop: true } } },
    ]);
  });
});

describe("lock (Mod+Shift+L)", () => {
  it("locks the selection when any of it is unlocked, otherwise unlocks it", () => {
    expect(lockToggle(["a", "b"], new Set(["a"]), null)).toEqual({ ids: ["a", "b"], lock: true });
    expect(lockToggle(["a", "b"], new Set(["a", "b", "c"]), null)).toEqual({
      ids: ["a", "b"],
      lock: false,
    });
    expect(lockToggle(["a"], undefined, null)).toEqual({ ids: ["a"], lock: true });
  });

  it("never locks the page itself", () => {
    expect(lockToggle(["root", "a"], new Set(), "root")).toEqual({ ids: ["a"], lock: true });
    expect(lockToggle(["root"], new Set(), "root")).toBeNull();
    expect(lockToggle([], new Set(), "root")).toBeNull();
  });
});
