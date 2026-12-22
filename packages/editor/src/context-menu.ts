/**
 * The right-click menu (P4B-13). It shows registry commands, so each item runs exactly what its
 * shortcut runs and shows that shortcut. Which commands appear, and in what order, is decided
 * here so it can be tested without a DOM.
 */
import type { Command } from "./commands.ts";

export type MenuEntry =
  | { kind: "command"; command: Command }
  | { kind: "submenu"; title: string; items: Command[] };
export type MenuSection = MenuEntry[];
export type MenuTarget = "layer" | "canvas";

type Slot = string | { submenu: string; prefixes: string[] };
/**
 * `keep`: disabled items stay, greyed, so the basic edit actions are always in the same place.
 * Elsewhere a disabled item is left out, which keeps the menu about what can be done here.
 */
type Layout = { keep?: boolean; slots: Slot[] };

const MORE: Layout = { slots: ["palette", "shortcuts"] };

const LAYOUT: Record<MenuTarget, Layout[]> = {
  layer: [
    { keep: true, slots: ["copy", "cut", "paste", "duplicate", "delete"] },
    { slots: ["select-parent", "select-children"] },
    {
      slots: [
        "group-stack",
        "add-auto-layout",
        "move-up",
        "move-down",
        "toggle-absolute",
        { submenu: "Align", prefixes: ["align-", "distribute-"] },
      ],
    },
    { slots: ["reveal-in-code", "play-animation", "add-comment"] },
    MORE,
  ],
  canvas: [
    { keep: true, slots: ["undo", "redo", "paste"] },
    { slots: [{ submenu: "Insert", prefixes: ["insert-"] }] },
    { slots: ["zoom-in", "zoom-out", "zoom-fit", "zoom-100"] },
    { slots: ["add-comment", "add-page"] },
    MORE,
  ],
};

const canRun = (c: Command) => c.enabled?.() ?? true;

export function contextMenuSections(
  commands: readonly Command[],
  target: MenuTarget,
): MenuSection[] {
  const byId = new Map(commands.map((c) => [c.id, c]));
  const sections: MenuSection[] = [];
  for (const layout of LAYOUT[target]) {
    const section: MenuSection = [];
    for (const slot of layout.slots) {
      if (typeof slot === "string") {
        const command = byId.get(slot);
        if (command && (layout.keep || canRun(command))) section.push({ kind: "command", command });
        continue;
      }
      const items = commands.filter((c) => slot.prefixes.some((p) => c.id.startsWith(p)));
      if (items.some(canRun)) section.push({ kind: "submenu", title: slot.submenu, items });
    }
    if (section.length) sections.push(section);
  }
  return sections;
}
