import {
  createDocument,
  type Node,
  type ProjectDocument,
  templateDocument,
} from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { createComponentOps } from "../components.ts";
import { createNodes, insertOps } from "../insert.ts";
import { parentMap } from "../tree.ts";
import {
  accessibilityChecks,
  alignOps,
  alignPositionOf,
  bindFontOps,
  contrastRatio,
  detachFontOps,
  directionOf,
  directionOps,
  displayOf,
  distributeOf,
  distributeOps,
  effective,
  fontPart,
  fontVariableOf,
  hexAlpha,
  isOverridden,
  type MeasureLayer,
  pageColors,
  replaceColorOps,
  resetProp,
  setProp,
  textResizingOf,
  textResizingOps,
  withAlpha,
} from "./model.ts";

const LIMITS = { pagesPerProject: 100 };
const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

function commit(doc: ProjectDocument, ops: Op[]) {
  const r = applyTransaction(doc, ops, LIMITS);
  if (!r.ok) throw new Error(r.error.message);
  return r.doc;
}

function counter(prefix: string) {
  let i = 0;
  return () => `${prefix}${++i}`;
}

function withStack() {
  let doc = createDocument({ id: ID, framework: "nextjs", ids: counter("p") });
  const root = doc.pages[0]?.root as string;
  const nodes = createNodes("stack", counter("s"));
  doc = commit(doc, insertOps(nodes, { parentId: root, index: 0 }));
  return { doc, root, id: nodes[0]?.id as string };
}

describe("cascade and overrides", () => {
  it("shows inherited values and marks overrides below desktop", () => {
    let { doc, id } = withStack();
    doc = commit(doc, [setProp(id, "tablet", "gap", 8)]);
    const node = doc.nodes[id] as Node;
    expect(effective(doc, node, "desktop", "gap")).toBe(16);
    expect(effective(doc, node, "tablet", "gap")).toBe(8);
    expect(effective(doc, node, "mobile", "gap")).toBe(8);
    expect(isOverridden(node, "tablet", "gap")).toBe(true);
    expect(isOverridden(node, "mobile", "gap")).toBe(false);
    expect(isOverridden(node, "desktop", "gap")).toBe(false);
    doc = commit(doc, [resetProp(id, "tablet", "gap")]);
    expect(doc.nodes[id]?.style.tablet).toBeUndefined();
  });
});

describe("layout controls", () => {
  it("maps the 9 align positions onto align/justify by direction", () => {
    let { doc, id } = withStack();
    const node = () => doc.nodes[id] as Node;
    doc = commit(doc, alignOps(doc, node(), "desktop", "Bottom right"));
    // Vertical stack: the main axis (justify) is vertical.
    expect(node().style.desktop).toMatchObject({ justify: "end", align: "end" });
    doc = commit(doc, alignOps(doc, node(), "desktop", "Top center"));
    expect(node().style.desktop).toMatchObject({ justify: "start", align: "center" });
    expect(alignPositionOf(doc, node(), "desktop")).toBe("Top center");
    // Horizontal: the same kind of position swaps the props.
    doc = commit(doc, directionOps(id, "desktop", "horizontal"));
    doc = commit(doc, alignOps(doc, node(), "desktop", "Center right"));
    expect(node().style.desktop).toMatchObject({ justify: "end", align: "center" });
    expect(directionOf(doc, node(), "desktop")).toBe("horizontal");
    doc = commit(doc, directionOps(id, "mobile", "wrap"));
    expect(directionOf(doc, node(), "mobile")).toBe("wrap");
    expect(directionOf(doc, node(), "desktop")).toBe("horizontal");
  });

  it("distribute is separate buttons and keeps the cross-axis align", () => {
    let { doc, id } = withStack();
    const node = () => doc.nodes[id] as Node;
    doc = commit(doc, alignOps(doc, node(), "desktop", "Center"));
    doc = commit(doc, distributeOps(doc, node(), "desktop", "between"));
    expect(distributeOf(doc, node(), "desktop")).toBe("between");
    doc = commit(doc, alignOps(doc, node(), "desktop", "Center left"));
    expect(node().style.desktop).toMatchObject({ justify: "between", align: "start" });
    doc = commit(doc, distributeOps(doc, node(), "desktop", "packed"));
    expect(node().style.desktop.justify).toBe("start");
  });

  it("reports Stack until every child is absolute (Free)", () => {
    let { doc, id } = withStack();
    expect(displayOf(doc, doc.nodes[id] as Node, "desktop")).toBe("stack");
    const kid = createNodes("text", counter("k"));
    doc = commit(doc, [
      ...insertOps(kid, { parentId: id, index: 0 }),
      setProp("k1", "desktop", "position", "absolute"),
    ]);
    expect(displayOf(doc, doc.nodes[id] as Node, "desktop")).toBe("free");
  });
});

describe("text resizing", () => {
  it("switches between auto width, auto height and fixed", () => {
    let doc = createDocument({ id: ID, framework: "nextjs" });
    const root = doc.pages[0]?.root as string;
    doc = commit(
      doc,
      insertOps(
        createNodes("text", () => "t1"),
        { parentId: root, index: 0 },
      ),
    );
    const node = () => doc.nodes.t1 as Node;
    expect(textResizingOf(doc, node(), "desktop")).toBe("autoWidth");
    doc = commit(doc, textResizingOps("t1", "desktop", "autoHeight", { width: 200.4, height: 20 }));
    expect(textResizingOf(doc, node(), "desktop")).toBe("autoHeight");
    doc = commit(doc, textResizingOps("t1", "desktop", "fixed", { width: 200, height: 48 }));
    expect(textResizingOf(doc, node(), "desktop")).toBe("fixed");
  });
});

describe("colors", () => {
  it("splits and joins hex alpha", () => {
    expect(hexAlpha("#11223380")).toEqual({ hex: "#112233", alpha: 0.5 });
    expect(withAlpha("#112233", 1)).toBe("#112233");
    expect(withAlpha("#112233", 0.5)).toBe("#11223380");
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
  });

  it("lists page colors and replaces one everywhere in one transaction", () => {
    let doc = templateDocument("landing", { projectId: ID, framework: "nextjs" });
    const root = doc.pages[0]?.root as string;
    const white = pageColors(doc, root).find(([c]) => c === "#ffffff");
    expect(white?.[1]).toBeGreaterThan(0);
    doc = commit(doc, replaceColorOps(doc, root, "#ffffff", "#fafafa"));
    expect(pageColors(doc, root).some(([c]) => c === "#ffffff")).toBe(false);
    expect(pageColors(doc, root).find(([c]) => c === "#fafafa")?.[1]).toBe(white?.[1]);
  });
});

describe("accessibility checks", () => {
  it("flags low contrast per breakpoint, missing alt and heading order", () => {
    let doc = createDocument({ id: ID, framework: "nextjs" });
    const root = doc.pages[0]?.root as string;
    const ids = counter("x");
    doc = commit(doc, [
      ...insertOps(createNodes("text", ids), { parentId: root, index: 0 }),
      ...insertOps(createNodes("image", ids), { parentId: root, index: 1 }),
      setProp("x1", "mobile", "textColor", "#dddddd"),
      { op: "setNodeFields", nodeId: "x1", fields: { tag: "h3" } },
    ]);
    const checks = accessibilityChecks(doc, root, parentMap(doc));
    expect(checks).toContainEqual({
      nodeId: "x1",
      bp: "mobile",
      message: expect.stringMatching(/contrast/),
    });
    expect(checks.some((c) => c.nodeId === "x1" && c.bp === "desktop")).toBe(false);
    expect(checks).toContainEqual({ nodeId: "x2", bp: null, message: "Image has no alt text" });
  });
});

describe("focus ring and tap target checks", () => {
  const setup = (ops: (link: string, root: string) => Op[]) => {
    let doc = createDocument({ id: ID, framework: "nextjs" });
    const root = doc.pages[0]?.root as string;
    const ids = counter("b");
    doc = commit(doc, insertOps(createNodes("button", ids), { parentId: root, index: 0 }));
    doc = commit(doc, ops("b1", root));
    return { doc, root, link: "b1" };
  };
  const messages = (doc: ProjectDocument, root: string, measure?: MeasureLayer) =>
    accessibilityChecks(doc, root, parentMap(doc), measure).filter((c) => c.nodeId === "b1");

  it("passes the default button on a white page", () => {
    const { doc, root } = setup(() => []);
    expect(messages(doc, root)).toEqual([]);
  });

  it("flags a focus ring that matches a dark page background, per breakpoint", () => {
    const { doc, root } = setup((_, r) => [
      setProp(r, "tablet", "fill", { type: "solid", color: "#111111" }),
    ]);
    const m = messages(doc, root);
    expect(m.map((c) => c.bp)).toEqual(["tablet", "mobile"]);
    expect(m[0]?.message).toMatch(/^Focus ring contrast [\d.]+:1 is below 3:1$/);
  });

  it("passes once the focus ring color contrasts with the parent", () => {
    const { doc, root } = setup((l, r) => [
      setProp(r, "desktop", "fill", { type: "solid", color: "#111111" }),
      setProp(l, "desktop", "textColor", "#ffffff"),
    ]);
    expect(messages(doc, root)).toEqual([]);
  });

  it("uses the parent background, not the button's own fill", () => {
    // A white ring on the button's dark fill would pass; on the white page it doesn't.
    const { doc, root } = setup((l) => [setProp(l, "desktop", "textColor", "#ffffff")]);
    expect(messages(doc, root).map((c) => c.bp)).toEqual(["desktop", "tablet", "mobile"]);
  });

  it("flags tap targets under 24 px on mobile from fixed sizes", () => {
    const { doc, root } = setup((l) => [
      setProp(l, "mobile", "height", { type: "fixed", value: 20 }),
      setProp(l, "mobile", "width", { type: "fixed", value: 80 }),
    ]);
    expect(messages(doc, root)).toEqual([
      { nodeId: "b1", bp: "mobile", message: "Tap target 80 × 20 px is under 24 px" },
    ]);
  });

  it("uses measured sizes from the canvas when given", () => {
    const { doc, root } = setup(() => []);
    const small: MeasureLayer = (id, bp) =>
      id === "b1" && bp === "mobile" ? { w: 23, h: 40 } : null;
    expect(messages(doc, root, small)).toEqual([
      { nodeId: "b1", bp: "mobile", message: "Tap target 23 × 40 px is under 24 px" },
    ]);
    const fine: MeasureLayer = () => ({ w: 24, h: 24 });
    expect(messages(doc, root, fine)).toEqual([]);
  });

  it("skips tap targets hidden on mobile", () => {
    const { doc, root } = setup((l) => [
      setProp(l, "mobile", "height", { type: "fixed", value: 10 }),
      { op: "setNodeFields", nodeId: l, fields: { hidden: { mobile: true } } },
    ]);
    expect(messages(doc, root)).toEqual([]);
  });
});

describe("selection colors with component instances", () => {
  it("counts and replaces colors set as instance overrides, not the component's own", () => {
    let doc = createDocument({ id: ID, framework: "nextjs" });
    const root = doc.pages[0]?.root as string;
    doc = commit(doc, insertOps(createNodes("button", counter("b")), { parentId: root, index: 0 }));
    const made = createComponentOps(doc, "b1", { component: "c1", instance: "i1" });
    if (!made.ok) throw new Error(made.message);
    doc = commit(doc, made.ops);
    const layer = doc.components.c1?.root as string;
    doc = commit(doc, [
      {
        op: "setInstanceOverride",
        nodeId: "i1",
        kind: "nodes",
        key: layer,
        value: { style: { mobile: { fill: { type: "solid", color: "#ff0000" } } } },
      },
    ]);
    const colors = new Map(pageColors(doc, root));
    expect(colors.get("#ff0000")).toBe(1);
    // The component main's own fill isn't a page color.
    expect(colors.has("#111827")).toBe(false);

    const ops = replaceColorOps(doc, root, "#ff0000", "#00aa00");
    expect(ops).toEqual([
      {
        op: "setInstanceOverride",
        nodeId: "i1",
        kind: "nodes",
        key: layer,
        value: { style: { mobile: { fill: { type: "solid", color: "#00aa00" } } } },
      },
    ]);
    doc = commit(doc, ops);
    expect(new Map(pageColors(doc, root)).get("#00aa00")).toBe(1);
  });
});

describe("text that follows a font variable (P11-32)", () => {
  const BODY = { family: "Georgia", weight: 400, size: 16, lineHeight: 1.5, letterSpacing: 0 };
  const PARTS = ["fontFamily", "fontWeight", "fontSize", "lineHeight", "letterSpacing"] as const;
  const BPS = ["desktop", "tablet", "mobile"] as const;

  /** Two texts, and the variables Body (smaller on Mobile) and Small. */
  function withTexts() {
    let doc = createDocument({ id: ID, framework: "nextjs", ids: counter("p") });
    const root = doc.pages[0]?.root as string;
    const ids: string[] = [];
    for (const prefix of ["a", "b"]) {
      const nodes = createNodes("text", counter(prefix));
      ids.push(nodes[0]?.id as string);
      doc = commit(doc, insertOps(nodes, { parentId: root, index: 0 }));
    }
    const font = { type: "font" as const, group: "" };
    doc = commit(doc, [
      {
        op: "upsertVariable",
        variable: {
          ...font,
          id: "body",
          name: "Body",
          cssName: "--body",
          value: { desktop: BODY, mobile: { ...BODY, size: 14 } },
        },
      },
      {
        op: "upsertVariable",
        variable: {
          ...font,
          id: "small",
          name: "Small",
          cssName: "--small",
          value: { desktop: { ...BODY, size: 12 } },
        },
      },
    ]);
    return { doc, a: ids[0] as string, b: ids[1] as string };
  }
  const node = (doc: ProjectDocument, id: string) => doc.nodes[id] as Node;
  const shown = (doc: ProjectDocument, id: string) =>
    BPS.map((bp) => PARTS.map((key) => fontPart(doc, node(doc, id), bp, key).value));

  it("takes each part from the variable, at the breakpoint shown", () => {
    let { doc, a } = withTexts();
    expect(fontPart(doc, node(doc, a), "desktop", "fontSize")).toEqual({ value: undefined });
    doc = commit(doc, bindFontOps(node(doc, a), "desktop", "body"));
    expect(fontVariableOf(doc, node(doc, a), "desktop")?.name).toBe("Body");
    expect(shown(doc, a)).toEqual([
      ["Georgia", 400, 16, 1.5, 0],
      ["Georgia", 400, 16, 1.5, 0],
      ["Georgia", 400, 14, 1.5, 0],
    ]);
    expect(fontPart(doc, node(doc, a), "mobile", "fontSize")).toEqual({ value: 14, from: "body" });
  });

  it("a part the layer sets itself wins, there and at narrower breakpoints", () => {
    let { doc, a } = withTexts();
    doc = commit(doc, [
      ...bindFontOps(node(doc, a), "desktop", "body"),
      setProp(a, "tablet", "fontSize", 40),
    ]);
    const size = (bp: (typeof BPS)[number]) => fontPart(doc, node(doc, a), bp, "fontSize");
    expect(size("desktop")).toEqual({ value: 16, from: "body" });
    expect(size("tablet")).toEqual({ value: 40 });
    expect(size("mobile")).toEqual({ value: 40 });
    expect(fontPart(doc, node(doc, a), "tablet", "fontFamily").from).toBe("body");
  });

  it("binding drops the text's own values, so all of it follows the variable", () => {
    let { doc, a } = withTexts();
    doc = commit(doc, [
      setProp(a, "desktop", "fontSize", 56),
      setProp(a, "desktop", "fontWeight", 700),
      setProp(a, "mobile", "fontSize", 32),
      setProp(a, "desktop", "textAlign", "center"),
    ]);
    doc = commit(doc, bindFontOps(node(doc, a), "desktop", "body"));
    expect(node(doc, a).style).toEqual({
      desktop: { font: { var: "body" }, textAlign: "center" },
      // Set for Mobile only: stays, like any other override, until it is reset there.
      mobile: { fontSize: 32 },
    });
  });

  it("detaching keeps what the text showed at every breakpoint, and leaves others bound", () => {
    let { doc, a, b } = withTexts();
    doc = commit(doc, [
      ...bindFontOps(node(doc, a), "desktop", "body"),
      ...bindFontOps(node(doc, b), "desktop", "body"),
      setProp(a, "desktop", "fontWeight", 700),
    ]);
    const before = shown(doc, a);
    const { variables } = doc;
    doc = commit(doc, detachFontOps(doc, a, "desktop"));
    expect(shown(doc, a)).toEqual(before);
    for (const bp of BPS) expect(fontVariableOf(doc, node(doc, a), bp)).toBeUndefined();
    expect(JSON.stringify(node(doc, a).style)).not.toContain("var");
    expect(fontVariableOf(doc, node(doc, b), "desktop")?.id).toBe("body");
    expect(doc.variables).toEqual(variables);
  });

  it("detaching on Tablet leaves Desktop bound", () => {
    let { doc, a } = withTexts();
    doc = commit(doc, bindFontOps(node(doc, a), "desktop", "body"));
    const before = shown(doc, a);
    doc = commit(doc, detachFontOps(doc, a, "tablet"));
    expect(shown(doc, a)).toEqual(before);
    expect(fontVariableOf(doc, node(doc, a), "desktop")?.id).toBe("body");
    expect(fontVariableOf(doc, node(doc, a), "tablet")).toBeUndefined();
    expect(fontVariableOf(doc, node(doc, a), "mobile")).toBeUndefined();
    // Reset at Tablet: follows Desktop, so the variable, again.
    doc = commit(
      doc,
      PARTS.map((key) => resetProp(a, "tablet", key)),
    );
    expect(fontVariableOf(doc, node(doc, a), "tablet")?.id).toBe("body");
  });

  it("a different variable on Tablet detaches on its own", () => {
    let { doc, a } = withTexts();
    doc = commit(doc, bindFontOps(node(doc, a), "desktop", "body"));
    doc = commit(doc, bindFontOps(node(doc, a), "tablet", "small"));
    expect(fontPart(doc, node(doc, a), "tablet", "fontSize")).toEqual({ value: 12, from: "small" });
    const before = shown(doc, a);
    doc = commit(doc, detachFontOps(doc, a, "tablet"));
    expect(shown(doc, a)).toEqual(before);
    expect(node(doc, a).style.tablet).not.toHaveProperty("font");
    expect(fontVariableOf(doc, node(doc, a), "desktop")?.id).toBe("body");
  });

  it("the contrast check counts a variable's size as the text's size", () => {
    let { doc, a } = withTexts();
    // 3.54:1 on white: enough for large text only.
    doc = commit(doc, [setProp(a, "desktop", "textColor", "#888888")]);
    const contrast = () =>
      accessibilityChecks(doc, a, parentMap(doc)).filter((c) => c.message.includes("contrast"));
    doc = commit(doc, bindFontOps(node(doc, a), "desktop", "body"));
    expect(contrast()).toHaveLength(3);
    const body = doc.variables.body as Extract<
      ProjectDocument["variables"][string],
      { type: "font" }
    >;
    doc = commit(doc, [
      { op: "upsertVariable", variable: { ...body, value: { desktop: { ...BODY, size: 32 } } } },
    ]);
    expect(contrast()).toEqual([]);
  });
});
