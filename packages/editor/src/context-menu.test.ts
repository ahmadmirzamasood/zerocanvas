import { describe, expect, it } from "vitest";
import type { Command } from "./commands.ts";
import { contextMenuSections, type MenuSection } from "./context-menu.ts";

const cmd = (id: string, enabled = true): Command => ({
  id,
  title: id,
  group: "Edit",
  enabled: () => enabled,
  run: () => {},
});

const ids = (sections: MenuSection[]) =>
  sections.map((s) =>
    s.map((e) => (e.kind === "command" ? e.command.id : `${e.title}[${e.items.map((c) => c.id)}]`)),
  );

describe("context menu", () => {
  it("lays out layer commands in sections, ending with the ways to find more", () => {
    const all = [
      "copy",
      "cut",
      "paste",
      "duplicate",
      "delete",
      "select-parent",
      "group-stack",
      "move-up",
      "move-down",
      "align-left",
      "distribute-horizontal",
      "reveal-in-code",
      "palette",
      "shortcuts",
    ].map((id) => cmd(id));
    expect(ids(contextMenuSections(all, "layer"))).toEqual([
      ["copy", "cut", "paste", "duplicate", "delete"],
      ["select-parent"],
      ["group-stack", "move-up", "move-down", "Align[align-left,distribute-horizontal]"],
      ["reveal-in-code"],
      ["palette", "shortcuts"],
    ]);
  });

  it("keeps disabled edit items (greyed) but drops other disabled items and empty sections", () => {
    const all = [
      cmd("copy", false),
      cmd("paste"),
      cmd("select-parent", false),
      cmd("select-children", false),
      cmd("play-animation", false),
      cmd("shortcuts"),
    ];
    const sections = contextMenuSections(all, "layer");
    expect(ids(sections)).toEqual([["copy", "paste"], ["shortcuts"]]);
    const first = sections[0]?.[0];
    expect(first?.kind === "command" && first.command.enabled?.()).toBe(false);
  });

  it("hides a submenu when none of its items can run, and shows it with greyed items otherwise", () => {
    const off = [cmd("align-left", false), cmd("distribute-vertical", false)];
    expect(ids(contextMenuSections(off, "layer"))).toEqual([]);
    const some = [cmd("align-left"), cmd("distribute-vertical", false)];
    expect(ids(contextMenuSections(some, "layer"))).toEqual([
      ["Align[align-left,distribute-vertical]"],
    ]);
  });

  it("offers paste, insert and view commands on empty canvas", () => {
    const all = [
      "undo",
      "redo",
      "paste",
      "insert-stack",
      "insert-text",
      "zoom-in",
      "zoom-fit",
      "add-page",
      "palette",
      "shortcuts",
      "delete",
    ].map((id) => cmd(id));
    expect(ids(contextMenuSections(all, "canvas"))).toEqual([
      ["undo", "redo", "paste"],
      ["Insert[insert-stack,insert-text]"],
      ["zoom-in", "zoom-fit"],
      ["add-page"],
      ["palette", "shortcuts"],
    ]);
  });
});
