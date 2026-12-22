import {
  type InstanceNode,
  type ProjectDocument,
  type TextNode,
  type TextSpan,
  templateDocument,
} from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { createComponentOps, exposePropOps, setLayerHiddenOps } from "./components.ts";
import {
  editSpans,
  plainText,
  type TextTarget,
  targetText,
  textEditOps,
  textTargetAt,
  withDraftText,
} from "./inline-text.ts";

const PROJECT = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

function run(doc: ProjectDocument, ops: Op[]) {
  const r = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!r.ok) throw new Error(r.error.message);
  return r;
}

function landing() {
  const doc = templateDocument("landing", { projectId: PROJECT, framework: "nextjs" });
  const text = Object.values(doc.nodes).find((n): n is TextNode => n.type === "text");
  if (!text) throw new Error("no text layer");
  return { doc, text };
}

/** The landing page with its first button turned into a component, placed as `inst1`. */
function withButton() {
  const doc = templateDocument("landing", { projectId: PROJECT, framework: "nextjs" });
  const button = Object.values(doc.nodes).find((x) => x.type === "link");
  if (button?.type !== "link") throw new Error("no button");
  const r = createComponentOps(doc, button.id, { component: "btn", instance: "inst1" });
  if (!r.ok) throw new Error(r.message);
  const label = button.children[0] as string;
  return { doc: run(doc, r.ops).doc, label };
}

const inst = (doc: ProjectDocument) => doc.nodes.inst1 as InstanceNode;

describe("editSpans", () => {
  const rich: TextSpan[] = [{ text: "Hello " }, { text: "bold", bold: true }, { text: " world" }];

  it("replaces plain text", () => {
    expect(editSpans([{ text: "Hello" }], "Goodbye")).toEqual([{ text: "Goodbye" }]);
  });

  it("returns the same spans when nothing changed", () => {
    expect(editSpans(rich, "Hello bold world")).toEqual(rich);
  });

  it("keeps formatting outside the edit", () => {
    expect(editSpans(rich, "Hello bold big world")).toEqual([
      { text: "Hello " },
      { text: "bold", bold: true },
      { text: " big world" },
    ]);
  });

  it("typing at the end of a span continues its formatting", () => {
    expect(editSpans(rich, "Hello boldest world")).toEqual([
      { text: "Hello " },
      { text: "boldest", bold: true },
      { text: " world" },
    ]);
  });

  it("typing at the start goes into the first span", () => {
    expect(editSpans([{ text: "b", bold: true }, { text: "c" }], "abc")).toEqual([
      { text: "ab", bold: true },
      { text: "c" },
    ]);
  });

  it("deleting across spans drops emptied spans and merges equal neighbours", () => {
    expect(editSpans(rich, "Hello world")).toEqual([{ text: "Hello world" }]);
  });

  it("clearing everything leaves no spans", () => {
    expect(editSpans(rich, "")).toEqual([]);
  });

  it("adds a line with a newline", () => {
    expect(editSpans([{ text: "One" }], "One\nTwo")).toEqual([{ text: "One\nTwo" }]);
  });

  it("fills empty content", () => {
    expect(editSpans([], "New")).toEqual([{ text: "New" }]);
  });

  it("a repeated character is kept once, not doubled", () => {
    expect(plainText(editSpans([{ text: "aa" }, { text: "a", italic: true }], "aaaa"))).toBe(
      "aaaa",
    );
  });
});

describe("textEditOps on a text layer", () => {
  it("is one op that sets the content; its inverse restores the layer", () => {
    const { doc, text } = landing();
    const target: TextTarget = { kind: "node", nodeId: text.id };
    const ops = textEditOps(doc, target, "Edited\nheadline");
    expect(ops).toEqual([
      {
        op: "setNodeFields",
        nodeId: text.id,
        fields: { content: [{ text: "Edited\nheadline" }] },
      },
    ]);
    const r = run(doc, ops);
    expect(targetText(r.doc, target)).toBe("Edited\nheadline");
    expect(run(r.doc, r.inverse).doc.nodes[text.id]).toEqual(text);
  });

  it("writes nothing when the text is unchanged", () => {
    const { doc, text } = landing();
    expect(textEditOps(doc, { kind: "node", nodeId: text.id }, plainText(text.content))).toEqual(
      [],
    );
  });

  it("writes nothing for a layer that is gone or isn't text", () => {
    const { doc } = landing();
    expect(textEditOps(doc, { kind: "node", nodeId: "missing" }, "x")).toEqual([]);
    const frame = Object.values(doc.nodes).find((n) => n.type === "frame");
    expect(textEditOps(doc, { kind: "node", nodeId: frame?.id ?? "" }, "x")).toEqual([]);
  });

  it("the draft document renders what the commit will write", () => {
    const { doc, text } = landing();
    const target: TextTarget = { kind: "node", nodeId: text.id };
    const draft = withDraftText(doc, target, "Draft");
    expect(draft.nodes[text.id]).toEqual(
      run(doc, textEditOps(doc, target, "Draft")).doc.nodes[text.id],
    );
    // Nothing else is copied: unchanged layers keep their identity.
    const other = Object.keys(doc.nodes).find((id) => id !== text.id) as string;
    expect(draft.nodes[other]).toBe(doc.nodes[other]);
  });
});

describe("textEditOps on an instance", () => {
  it("writes a text override for the layer, leaving the main component alone", () => {
    const { doc, label } = withButton();
    const target: TextTarget = { kind: "instance", instanceId: "inst1", layerId: label };
    const ops = textEditOps(doc, target, "Buy now");
    expect(ops).toEqual([
      {
        op: "setInstanceOverride",
        nodeId: "inst1",
        kind: "nodes",
        key: label,
        value: { content: [{ text: "Buy now" }] },
      },
    ]);
    const after = run(doc, ops).doc;
    expect(targetText(after, target)).toBe("Buy now");
    expect(after.nodes[label]).toEqual(doc.nodes[label]);
  });

  it("keeps the layer's other overrides", () => {
    const { doc: base, label } = withButton();
    const doc = run(base, setLayerHiddenOps(inst(base), label, true)).doc;
    const ops = textEditOps(doc, { kind: "instance", instanceId: "inst1", layerId: label }, "Go");
    expect(ops[0]).toMatchObject({
      value: { hidden: { desktop: true }, content: [{ text: "Go" }] },
    });
  });

  it("typing the main component's text back clears the override", () => {
    const { doc: base, label } = withButton();
    const target: TextTarget = { kind: "instance", instanceId: "inst1", layerId: label };
    const main = targetText(base, target) as string;
    const doc = run(base, textEditOps(base, target, "Other")).doc;
    const ops = textEditOps(doc, target, main);
    expect(ops).toEqual([
      { op: "setInstanceOverride", nodeId: "inst1", kind: "nodes", key: label },
    ]);
    expect(inst(run(doc, ops).doc).overrides.nodes).toEqual({});
  });

  it("a layer exposed as a text property sets the property instead", () => {
    const { doc: base, label } = withButton();
    const doc = run(base, exposePropOps(base, "btn", label, "content", "label")).doc;
    const target: TextTarget = { kind: "instance", instanceId: "inst1", layerId: label };
    const ops = textEditOps(doc, target, "Sign up");
    expect(ops).toEqual([
      { op: "setInstanceOverride", nodeId: "inst1", kind: "props", key: "label", value: "Sign up" },
    ]);
    const after = run(doc, ops).doc;
    expect(targetText(after, target)).toBe("Sign up");
    expect(withDraftText(doc, target, "Sign up").nodes.inst1).toEqual(after.nodes.inst1);
  });

  it("the draft document renders what the commit will write", () => {
    const { doc, label } = withButton();
    const target: TextTarget = { kind: "instance", instanceId: "inst1", layerId: label };
    expect(withDraftText(doc, target, "Draft").nodes.inst1).toEqual(
      run(doc, textEditOps(doc, target, "Draft")).doc.nodes.inst1,
    );
  });

  it("refuses a layer outside the component", () => {
    const { doc } = withButton();
    const outside = Object.values(doc.nodes).find(
      (n) =>
        n.type === "text" &&
        !targetText(doc, { kind: "instance", instanceId: "inst1", layerId: n.id }),
    );
    expect(outside).toBeDefined();
    expect(
      textEditOps(doc, { kind: "instance", instanceId: "inst1", layerId: outside?.id ?? "" }, "x"),
    ).toEqual([]);
  });
});

describe("textTargetAt", () => {
  it("double-clicking the selected text layer edits it", () => {
    const { doc, text } = landing();
    const path = ["root", "section", text.id];
    expect(textTargetAt(doc, text.id, path, null)).toEqual({ kind: "node", nodeId: text.id });
  });

  it("nothing when the pointer isn't on the selection or it isn't text", () => {
    const { doc, text } = landing();
    expect(textTargetAt(doc, text.id, ["root", "other"], null)).toBeNull();
    expect(textTargetAt(doc, null, ["root", text.id], null)).toBeNull();
    const frame = Object.values(doc.nodes).find((n) => n.type === "frame");
    expect(textTargetAt(doc, frame?.id ?? null, ["root", frame?.id ?? ""], null)).toBeNull();
  });

  it("a selected instance edits the component text layer under the pointer", () => {
    const { doc, label } = withButton();
    expect(textTargetAt(doc, "inst1", ["root", "inst1"], label)).toEqual({
      kind: "instance",
      instanceId: "inst1",
      layerId: label,
    });
    expect(textTargetAt(doc, "inst1", ["root", "inst1"], null)).toBeNull();
    expect(textTargetAt(doc, "inst1", ["root", "inst1"], "inst1")).toBeNull();
  });
});
