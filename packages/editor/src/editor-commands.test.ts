import { childrenOf, type Node, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { parseShortcut } from "./commands.ts";
import { type CommandContext, editorCommands } from "./editor-commands.ts";

function context(over: Partial<CommandContext> = {}): CommandContext & { applied: Op[][] } {
  const doc = templateDocument("landing", {
    projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    framework: "nextjs",
  });
  const applied: Op[][] = [];
  const noop = () => {};
  return {
    doc,
    pageRoot: doc.pages[0]?.root ?? null,
    selection: [],
    editing: "desktop",
    apply: (ops) => {
      applied.push(ops);
      const r = applyTransaction(doc, ops, { pagesPerProject: 100 });
      return r.ok ? null : { message: r.error.message };
    },
    undo: noop,
    redo: noop,
    canUndo: true,
    canRedo: false,
    setSelection: noop,
    setBreakpoint: noop,
    setView: noop,
    setLeftTab: noop,
    setRightTab: noop,
    openPage: noop,
    insert: noop,
    canvas: { current: null },
    openPalette: noop,
    openShortcuts: noop,
    applied,
    ...over,
  };
}

describe("editor commands", () => {
  it("registers every editor action once, with no clashing shortcuts", () => {
    const commands = editorCommands(context());
    const ids = commands.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      "undo",
      "redo",
      "delete",
      "duplicate",
      "select-parent",
      "select-children",
      "select-all",
      "select-none",
      "insert-stack",
      "insert-grid",
      "insert-text",
      "insert-image",
      "insert-button",
      "insert-icon",
      "move-up",
      "move-down",
      "nudge-left",
      "nudge-right-big",
      "nudge-up",
      "nudge-down-big",
      "add-auto-layout",
      "group-stack",
      "toggle-absolute",
      "zoom-in",
      "zoom-out",
      "zoom-fit",
      "zoom-100",
      "view-design",
      "view-code",
      "reveal-in-code",
      "reveal-in-design",
      "edit-desktop",
      "edit-tablet",
      "edit-mobile",
      "panel-pages",
      "panel-layers",
      "panel-inspect",
      "add-page",
      "preview",
      "palette",
      "shortcuts",
      "add-comment",
    ])
      expect(ids).toContain(id);
    const seen = new Map<string, string>();
    // Escape leaves comment mode before it means "Select parent"; listed first, it wins.
    for (const c of commands.filter((c) => c.id !== "stop-commenting"))
      for (const s of c.shortcuts ?? []) {
        const p = parseShortcut(s);
        const key = `${p.mod}${p.shift}${p.alt}${p.key.toLowerCase()}`;
        expect(seen.get(key), `${s} used by ${seen.get(key)} and ${c.id}`).toBeUndefined();
        seen.set(key, c.id);
      }
  });

  it("C toggles comment mode and Escape leaves it before selecting the parent", () => {
    let placing = false;
    const setPlacing = (on: boolean) => {
      placing = on;
    };
    const tabs: string[] = [];
    const ctx = () =>
      context({ comments: { placing, setPlacing }, setRightTab: (t) => tabs.push(t) });
    editorCommands(ctx())
      .find((c) => c.id === "add-comment")
      ?.run();
    expect(placing).toBe(true);
    expect(tabs).toEqual(["comments"]);
    const onEscape = editorCommands(ctx()).find(
      (c) => c.shortcuts?.includes("Escape") && (c.enabled?.() ?? true),
    );
    expect(onEscape?.id).toBe("stop-commenting");
    onEscape?.run();
    expect(placing).toBe(false);
    expect(
      editorCommands(context())
        .find((c) => c.id === "add-comment")
        ?.enabled?.(),
    ).toBe(false);
  });

  it("disables selection commands with nothing selected and runs them with a selection", () => {
    const empty = editorCommands(context());
    expect(empty.find((c) => c.id === "delete")?.enabled?.()).toBe(false);
    const ctx = context();
    const sections = childrenOf(ctx.doc?.nodes[ctx.pageRoot as string] as Node);
    const commands = editorCommands({ ...ctx, selection: [sections[1] as string] });
    commands.find((c) => c.id === "move-up")?.run();
    commands.find((c) => c.id === "duplicate")?.run();
    expect(ctx.applied).toHaveLength(2);
    expect(ctx.applied[0]).toEqual([
      { op: "moveNode", nodeId: sections[1], parentId: ctx.pageRoot, index: 0 },
    ]);
    expect(ctx.applied[1]?.[0]).toMatchObject({
      op: "insertNodes",
      parentId: ctx.pageRoot,
      index: 2,
    });
  });
  it("Mod+A selects the selection's siblings, or the top-level layers, skipping locked ones", () => {
    let picked: string[] = [];
    const ctx = context({ setSelection: (ids) => (picked = ids) });
    const root = ctx.pageRoot as string;
    const sections = childrenOf(ctx.doc?.nodes[root] as Node) as string[];
    const selectAll = (over: Partial<CommandContext>) =>
      editorCommands({ ...ctx, ...over }).find((c) => c.id === "select-all");
    expect(selectAll({})?.shortcuts).toEqual(["Mod+A"]);
    selectAll({})?.run();
    expect(picked).toEqual(sections);
    const kids = childrenOf(ctx.doc?.nodes[sections[0] as string] as Node) as string[];
    selectAll({ selection: [kids[0] as string], locked: new Set([kids[1] as string]) })?.run();
    expect(picked).toEqual(kids.filter((k) => k !== kids[1]));
    // Nothing to select: every top-level layer locked.
    expect(selectAll({ locked: new Set(sections) })?.enabled?.()).toBe(false);
  });

  it("arrows nudge an absolute layer (Shift: 10 px) as one burst group per selection", () => {
    const base = context();
    const hero = childrenOf(base.doc?.nodes[base.pageRoot as string] as Node)[0] as string;
    const id = childrenOf(base.doc?.nodes[hero] as Node)[0] as string;
    const made = applyTransaction(
      base.doc as never,
      [
        { op: "setProp", nodeId: id, breakpoint: "desktop", key: "position", value: "absolute" },
        { op: "setProp", nodeId: id, breakpoint: "desktop", key: "left", value: 10 },
        { op: "setProp", nodeId: id, breakpoint: "desktop", key: "top", value: 20 },
      ],
      { pagesPerProject: 100 },
    );
    if (!made.ok) throw new Error(made.error.message);
    const calls: { ops: Op[]; group?: string }[] = [];
    const keys: string[] = [];
    const ctx = context({
      doc: made.doc,
      selection: [id],
      editing: "tablet",
      apply: (ops, options) => {
        calls.push({ ops, group: options?.group });
        return null;
      },
      nudgeBurst: (key) => {
        keys.push(key);
        return `g:${key}`;
      },
    });
    const commands = editorCommands(ctx);
    const byKey = (k: string) =>
      commands.find((c) => c.shortcuts?.includes(k) && (c.enabled?.() ?? true));
    byKey("ArrowRight")?.run();
    byKey("Shift+ArrowDown")?.run();
    expect(calls).toEqual([
      {
        ops: [{ op: "setProp", nodeId: id, breakpoint: "tablet", key: "left", value: 11 }],
        group: `g:tablet:${id}`,
      },
      {
        ops: [{ op: "setProp", nodeId: id, breakpoint: "tablet", key: "top", value: 30 }],
        group: `g:tablet:${id}`,
      },
    ]);
    // Nothing selected: the arrows are left to the page.
    expect(
      editorCommands(context())
        .find((c) => c.id === "nudge-up")
        ?.enabled?.(),
    ).toBe(false);
  });
});
