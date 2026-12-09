import { childrenOf, type Node, templateDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import type { CanvasApi } from "./canvas.tsx";
import { parseShortcut } from "./commands.ts";
import { createComponentOps } from "./components.ts";
import { type CommandContext, editorCommands, ungroupNow } from "./editor-commands.ts";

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
      "ungroup",
      "toggle-absolute",
      "zoom-in",
      "zoom-out",
      "zoom-fit",
      "zoom-100",
      "zoom-selection",
      "toggle-hidden",
      "toggle-lock",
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

  it("Mod+Shift+G ungroups a frame, asking first when the frame's styling would be lost", () => {
    const base = context();
    const root = base.pageRoot as string;
    const hero = childrenOf(base.doc?.nodes[root] as Node)[0] as string;
    const heroKids = [...childrenOf(base.doc?.nodes[hero] as Node)];
    const filled = applyTransaction(
      base.doc as never,
      [
        {
          op: "setProp",
          nodeId: hero,
          breakpoint: "desktop",
          key: "fill",
          value: { type: "solid", color: "#ffeecc" },
        },
      ],
      { pagesPerProject: 100 },
    );
    if (!filled.ok) throw new Error(filled.error.message);
    const requests: unknown[] = [];
    let picked: string[] = [];
    const ctx = context({
      doc: filled.doc,
      selection: [hero],
      confirmUngroup: (r) => requests.push(r),
      setSelection: (ids) => {
        picked = ids;
      },
    });
    const cmd = editorCommands(ctx).find((c) => c.shortcuts?.includes("Mod+Shift+G"));
    expect(cmd?.id).toBe("ungroup");
    expect(cmd?.enabled?.()).toBe(true);
    cmd?.run();
    // Asked, nothing applied yet.
    expect(requests).toEqual([
      expect.objectContaining({ id: hero, losses: expect.arrayContaining(["fill"]) }),
    ]);
    expect(ctx.applied).toHaveLength(0);
    // Confirmed: one transaction, the children selected.
    ungroupNow(ctx, hero);
    expect(ctx.applied).toHaveLength(1);
    expect(ctx.applied[0]?.at(-1)).toEqual({ op: "deleteNode", nodeId: hero });
    expect(picked).toEqual(heroKids);
    // Where the editor can't ask, it ungroups at once (Undo restores it).
    const direct = context({ doc: filled.doc, selection: [hero] });
    editorCommands(direct)
      .find((c) => c.id === "ungroup")
      ?.run();
    expect(direct.applied).toHaveLength(1);
  });

  it("can't ungroup the page, several layers, an instance or a component main", () => {
    const base = context();
    const root = base.pageRoot as string;
    const sections = childrenOf(base.doc?.nodes[root] as Node) as string[];
    const enabled = (over: Partial<CommandContext>) =>
      editorCommands({ ...base, ...over })
        .find((c) => c.id === "ungroup")
        ?.enabled?.();
    expect(enabled({ selection: [] })).toBe(false);
    expect(enabled({ selection: [root] })).toBe(false);
    expect(enabled({ selection: [sections[0] as string, sections[1] as string] })).toBe(false);
    const made = createComponentOps(base.doc as never, sections[1] as string, {
      component: "cmp",
      instance: "inst",
    });
    if (!made.ok) throw new Error(made.message);
    const withComponent = applyTransaction(base.doc as never, made.ops, { pagesPerProject: 100 });
    if (!withComponent.ok) throw new Error(withComponent.error.message);
    expect(enabled({ doc: withComponent.doc, selection: ["inst"] })).toBe(false);
    expect(enabled({ doc: withComponent.doc, selection: [sections[1] as string] })).toBe(false);
  });

  it("Shift+2 zooms the canvas to the selection on the editing breakpoint", () => {
    const calls: [string, string[]][] = [];
    const noop = () => {};
    const api: CanvasApi = {
      fit: noop,
      zoomTo: noop,
      zoomIn: noop,
      zoomOut: noop,
      zoomToNodes: (bp, ids) => {
        calls.push([bp, [...ids]]);
      },
    };
    const base = context({ canvas: { current: api } });
    const sections = childrenOf(base.doc?.nodes[base.pageRoot as string] as Node) as string[];
    const zoom = (over: Partial<CommandContext>) =>
      editorCommands({ ...base, ...over }).find((c) => c.shortcuts?.includes("Shift+2"));
    expect(zoom({})?.id).toBe("zoom-selection");
    expect(zoom({})?.group).toBe("View");
    expect(zoom({})?.enabled?.()).toBe(false);
    const cmd = zoom({
      selection: [sections[0] as string, sections[2] as string],
      editing: "mobile",
    });
    expect(cmd?.enabled?.()).toBe(true);
    cmd?.run();
    expect(calls).toEqual([["mobile", [sections[0], sections[2]]]]);
    expect(base.applied).toHaveLength(0);
  });

  it("Mod+Shift+H hides the selection on the editing breakpoint in one transaction", () => {
    const base = context();
    const root = base.pageRoot as string;
    const sections = childrenOf(base.doc?.nodes[root] as Node) as string[];
    const hide = (over: Partial<CommandContext>) =>
      editorCommands({ ...base, ...over }).find((c) => c.shortcuts?.includes("Mod+Shift+H"));
    expect(hide({})?.id).toBe("toggle-hidden");
    expect(hide({ editing: "tablet" })?.title).toBe("Hide or show on Tablet");
    expect(hide({})?.enabled?.()).toBe(false);
    expect(hide({ selection: [root] })?.enabled?.()).toBe(false);
    const cmd = hide({
      selection: [sections[0] as string, sections[1] as string],
      editing: "tablet",
    });
    expect(cmd?.enabled?.()).toBe(true);
    cmd?.run();
    expect(base.applied).toEqual([
      [
        { op: "setNodeFields", nodeId: sections[0], fields: { hidden: { tablet: true } } },
        { op: "setNodeFields", nodeId: sections[1], fields: { hidden: { tablet: true } } },
      ],
    ]);
  });

  it("Mod+Shift+L locks the selection, or unlocks it when it is all locked", () => {
    const calls: [string[], boolean][] = [];
    const setLocked = (ids: string[], on: boolean) => {
      calls.push([ids, on]);
    };
    const base = context({ setLocked });
    const root = base.pageRoot as string;
    const [a, b] = childrenOf(base.doc?.nodes[root] as Node) as [string, string];
    const lock = (over: Partial<CommandContext>) =>
      editorCommands({ ...base, ...over }).find((c) => c.shortcuts?.includes("Mod+Shift+L"));
    expect(lock({})?.id).toBe("toggle-lock");
    expect(lock({})?.enabled?.()).toBe(false);
    expect(lock({ selection: [root] })?.enabled?.()).toBe(false);
    // Where the editor keeps no locks, there's nothing to toggle.
    expect(lock({ selection: [a], setLocked: undefined })?.enabled?.()).toBe(false);
    lock({ selection: [a, b], locked: new Set([a]) })?.run();
    lock({ selection: [a, b], locked: new Set([a, b]) })?.run();
    expect(calls).toEqual([
      [[a, b], true],
      [[a, b], false],
    ]);
    // Locks are editor state, not the document: nothing applied.
    expect(base.applied).toHaveLength(0);
  });
});
