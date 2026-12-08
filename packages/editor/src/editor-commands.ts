/**
 * Every Design View command (P4-10). Shortcuts, the Cmd+K palette and the shortcut sheet all
 * come from this list, so adding an action here makes it reachable everywhere.
 */
import {
  activeBreakpoints,
  type BreakpointId,
  childrenOf,
  type Node,
  newId,
  type ProjectDocument,
} from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { alignOps, alignState, distributeOps } from "./align.ts";
import {
  addAutoLayoutOps,
  canAddAutoLayout,
  groupable,
  groupIntoStackOps,
  type MeasureBox,
} from "./auto-layout.ts";
import type { CanvasApi } from "./canvas.tsx";
import type { Command } from "./commands.ts";
import { deleteOps, duplicateOps, isAbsolute, reorderOps } from "./gestures.ts";
import { selectAllTargets } from "./hit.ts";
import { INSERT_LABEL, INSERT_SHORTCUT, INSERT_TOOLS, type InsertTool } from "./insert.ts";
import { BREAKPOINT_LABEL } from "./labels.ts";
import { hideToggleOps, lockToggle } from "./layer-toggles.ts";
import { type ArrowDir, nudgeOps } from "./nudge.ts";
import { addPageOps } from "./pages.ts";
import type { LeftTab, RightTab } from "./panels.tsx";
import { parentMap } from "./tree.ts";
import { type UngroupLoss, ungroupable, ungroupLosses, ungroupOps } from "./ungroup.ts";

export type CommandContext = {
  doc: ProjectDocument | null;
  pageRoot: string | null;
  selection: string[];
  editing: BreakpointId;
  /** `group` joins the previous transaction's undo step when it has the same group. */
  apply: (ops: Op[], options?: { group?: string }) => { message: string } | null;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  setSelection: (ids: string[]) => void;
  setBreakpoint: (bp: BreakpointId) => void;
  setView: (v: "design" | "code") => void;
  setLeftTab: (t: LeftTab) => void;
  setRightTab: (t: RightTab) => void;
  openPage: (id: string) => void;
  insert: (tool: InsertTool) => void;
  canvas: { current: CanvasApi | null };
  /** Rendered boxes at the editing breakpoint (auto-layout inference needs them). */
  measure?: MeasureBox;
  openPalette: () => void;
  openShortcuts: () => void;
  /** The editor tour (P10-6). */
  openTour?: () => void;
  /** Absent where Preview isn't configured. */
  openPreview?: () => void;
  openPublish?: () => void;
  /** ▶ Play the selection's animations on the canvas (P6A-4). */
  playAnimation?: () => void;
  /** Comment mode (P8-1): absent where comments aren't available. */
  comments?: { placing: boolean; setPlacing: (on: boolean) => void };
  /** Copy, cut and paste (P4B-1); the shortcuts reach them through clipboard events. */
  clipboard?: { copy: () => void; cut: () => void; paste: () => void };
  /** Layers locked on the canvas; Select all skips them (P4B-4). */
  locked?: ReadonlySet<string>;
  /** Locks or unlocks layers, as the Layers panel's lock button does (P4B-9). */
  setLocked?: (ids: string[], locked: boolean) => void;
  /** Names the undo group of a nudge, so a burst of arrow presses is one step (P4B-5). */
  nudgeBurst?: (key: string) => string;
  /**
   * Asks before an Ungroup that loses styling (P4B-6); the editor calls `ungroupNow` once the
   * user confirms. Without it, Ungroup runs straight away (Undo restores the layer).
   */
  confirmUngroup?: (request: { id: string; name: string; losses: UngroupLoss[] }) => void;
};

/** Ungroups `id` against the current document and selects its children. */
export function ungroupNow(
  ctx: Pick<CommandContext, "doc" | "editing" | "measure" | "apply" | "setSelection">,
  id: string,
): void {
  if (!ctx.doc) return;
  const r = ungroupOps(ctx.doc, id, ctx.editing, ctx.measure);
  if (r && !ctx.apply(r.ops)) ctx.setSelection(r.children);
}

/** Align shortcuts (P4B-2): A/D left and right, H/V centres, W/S top and bottom. */
const ALIGN_COMMANDS = [
  ["left", "Align left", "Alt+A"],
  ["center", "Align horizontal centers", "Alt+H"],
  ["right", "Align right", "Alt+D"],
  ["top", "Align top", "Alt+W"],
  ["middle", "Align vertical centers", "Alt+V"],
  ["bottom", "Align bottom", "Alt+S"],
] as const;

const NUDGE_COMMANDS = [
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
] as const satisfies readonly (readonly [ArrowDir, string])[];

export function editorCommands(ctx: CommandContext): Command[] {
  const { doc, selection } = ctx;
  const parents = doc ? parentMap(doc) : new Map<string, string>();
  const has = () => Boolean(doc) && selection.length > 0;
  const single = () => (doc && selection.length === 1 ? (selection[0] as string) : null);
  const align = () =>
    doc
      ? alignState(doc, parents, selection, ctx.editing, ctx.pageRoot)
      : ({ kind: "none" } as const);
  const copyable = () => has() && selection.some((id) => id !== ctx.pageRoot);

  const move = (dir: -1 | 1) => {
    const id = single();
    const parentId = id ? parents.get(id) : undefined;
    if (!doc || !id || !parentId) return;
    const others = childrenOf(doc.nodes[parentId] as Node).filter((c) => c !== id);
    const at = childrenOf(doc.nodes[parentId] as Node).indexOf(id) + dir;
    if (at < 0 || at > others.length) return;
    ctx.apply(reorderOps(doc, parents, [id], parentId, at));
  };

  const nudgeFor = (dir: ArrowDir, big: boolean) =>
    doc
      ? nudgeOps(
          {
            doc,
            parents,
            selection,
            bp: ctx.editing,
            pageRoot: ctx.pageRoot,
            measure: ctx.measure,
          },
          dir,
          big,
        )
      : null;
  const nudge = (dir: ArrowDir, big: boolean) => {
    const ops = nudgeFor(dir, big);
    if (!ops?.length) return;
    const group = ctx.nudgeBurst?.(`${ctx.editing}:${selection.join(",")}`);
    ctx.apply(ops, group ? { group } : undefined);
  };

  const groupStack = () => {
    if (!doc || !ctx.measure || selection.includes(ctx.pageRoot ?? "")) return;
    const r = groupIntoStackOps(doc, selection, ctx.editing, ctx.measure, newId);
    if (r && !ctx.apply(r.ops)) ctx.setSelection([r.stackId]);
  };

  const ungroupTarget = () => {
    const id = single();
    return doc && id && id !== ctx.pageRoot && ungroupable(doc, parents, id) ? id : null;
  };
  const ungroup = () => {
    const id = ungroupTarget();
    if (!doc || !id) return;
    const losses = ungroupLosses(doc, id);
    if (losses.length && ctx.confirmUngroup)
      ctx.confirmUngroup({ id, name: doc.nodes[id]?.name ?? "", losses });
    else ungroupNow(ctx, id);
  };

  const selectAll = () =>
    doc && ctx.pageRoot
      ? selectAllTargets({
          doc,
          parents,
          pageRoot: ctx.pageRoot,
          selection,
          bp: ctx.editing,
          locked: ctx.locked,
        })
      : [];

  const hideOps = () => (doc ? hideToggleOps(doc, selection, ctx.editing, ctx.pageRoot) : null);
  const lockFor = () => (doc ? lockToggle(selection, ctx.locked, ctx.pageRoot) : null);

  const commands: Command[] = [
    // Before "Select parent", which also uses Escape: leaving comment mode comes first.
    {
      id: "stop-commenting",
      title: "Stop adding comments",
      group: "Insert",
      shortcuts: ["Escape"],
      enabled: () => Boolean(ctx.comments?.placing),
      run: () => ctx.comments?.setPlacing(false),
    },
    {
      id: "add-comment",
      title: "Add comment",
      group: "Insert",
      shortcuts: ["C"],
      enabled: () => Boolean(doc && ctx.comments),
      run: () => {
        ctx.comments?.setPlacing(!ctx.comments.placing);
        ctx.setRightTab("comments");
      },
    },
    {
      id: "undo",
      title: "Undo",
      group: "Edit",
      shortcuts: ["Mod+Z"],
      enabled: () => ctx.canUndo,
      run: ctx.undo,
    },
    {
      id: "redo",
      title: "Redo",
      group: "Edit",
      shortcuts: ["Mod+Shift+Z", "Mod+Y"],
      enabled: () => ctx.canRedo,
      run: ctx.redo,
    },
    {
      id: "delete",
      title: "Delete selection",
      group: "Edit",
      shortcuts: ["Delete", "Backspace"],
      enabled: has,
      run: () => {
        if (!doc) return;
        const ops = deleteOps(selection, parents);
        if (ops.length && !ctx.apply(ops)) ctx.setSelection([]);
      },
    },
    {
      id: "copy",
      title: "Copy",
      group: "Edit",
      shortcuts: ["Mod+C"],
      native: true,
      enabled: () => Boolean(ctx.clipboard) && copyable(),
      run: () => ctx.clipboard?.copy(),
    },
    {
      id: "cut",
      title: "Cut",
      group: "Edit",
      shortcuts: ["Mod+X"],
      native: true,
      enabled: () => Boolean(ctx.clipboard) && copyable(),
      run: () => ctx.clipboard?.cut(),
    },
    {
      id: "paste",
      title: "Paste",
      group: "Edit",
      shortcuts: ["Mod+V"],
      native: true,
      enabled: () => Boolean(ctx.clipboard && doc && ctx.pageRoot),
      run: () => ctx.clipboard?.paste(),
    },
    {
      id: "duplicate",
      title: "Duplicate selection",
      group: "Edit",
      shortcuts: ["Mod+D"],
      enabled: has,
      run: () => {
        if (!doc) return;
        const { ops, copies } = duplicateOps(doc, parents, selection, newId);
        if (ops.length && !ctx.apply(ops)) ctx.setSelection(copies);
      },
    },
    {
      id: "select-parent",
      title: "Select parent",
      group: "Select",
      shortcuts: ["Escape"],
      enabled: has,
      run: () => {
        const parent = parents.get(selection[0] as string);
        ctx.setSelection(parent && parent !== ctx.pageRoot ? [parent] : []);
      },
    },
    {
      id: "select-children",
      title: "Select children",
      group: "Select",
      shortcuts: ["Enter"],
      enabled: () => {
        const id = single();
        return Boolean(id && doc && childrenOf(doc.nodes[id] as Node).length);
      },
      run: () => ctx.setSelection([...childrenOf(doc?.nodes[single() as string] as Node)]),
    },
    {
      id: "select-all",
      title: "Select all",
      group: "Select",
      shortcuts: ["Mod+A"],
      enabled: () => selectAll().length > 0,
      run: () => ctx.setSelection(selectAll()),
    },
    {
      id: "select-none",
      title: "Select nothing",
      group: "Select",
      enabled: has,
      run: () => ctx.setSelection([]),
    },
    ...INSERT_TOOLS.map(
      (tool): Command => ({
        id: `insert-${tool}`,
        title: `Insert ${INSERT_LABEL[tool]}`,
        group: "Insert",
        shortcuts: INSERT_SHORTCUT[tool] ? [INSERT_SHORTCUT[tool] as string] : undefined,
        enabled: () => Boolean(doc && ctx.pageRoot),
        run: () => ctx.insert(tool),
      }),
    ),
    {
      id: "move-up",
      title: "Move up",
      group: "Arrange",
      shortcuts: ["Alt+ArrowUp"],
      enabled: () => Boolean(single()),
      run: () => move(-1),
    },
    {
      id: "move-down",
      title: "Move down",
      group: "Arrange",
      shortcuts: ["Alt+ArrowDown"],
      enabled: () => Boolean(single()),
      run: () => move(1),
    },
    ...NUDGE_COMMANDS.flatMap(([dir, key]) =>
      [false, true].map(
        (big): Command => ({
          id: big ? `nudge-${dir}-big` : `nudge-${dir}`,
          title: big ? `Nudge ${dir} 10 px` : `Nudge ${dir}`,
          group: "Arrange",
          shortcuts: [big ? `Shift+${key}` : key],
          enabled: () => nudgeFor(dir, big) !== null,
          run: () => nudge(dir, big),
        }),
      ),
    ),
    {
      id: "add-auto-layout",
      title: "Add auto layout",
      group: "Arrange",
      shortcuts: ["Shift+A"],
      enabled: () => {
        const id = single();
        if (doc && id) return canAddAutoLayout(doc, id, ctx.editing);
        return Boolean(doc && selection.length > 1 && groupable(doc, parents, selection));
      },
      run: () => {
        const id = single();
        if (!doc || !ctx.measure) return;
        if (!id) return groupStack();
        const ops = addAutoLayoutOps(doc, id, ctx.editing, ctx.measure);
        if (ops?.length) ctx.apply(ops);
      },
    },
    {
      id: "group-stack",
      title: "Group into stack",
      group: "Arrange",
      shortcuts: ["Mod+G"],
      enabled: () =>
        Boolean(doc && selection.length > 0 && groupable(doc, parents, selection)) &&
        !selection.includes(ctx.pageRoot ?? ""),
      run: () => groupStack(),
    },
    {
      id: "ungroup",
      title: "Ungroup",
      group: "Arrange",
      shortcuts: ["Mod+Shift+G"],
      enabled: () => ungroupTarget() !== null,
      run: ungroup,
    },
    ...ALIGN_COMMANDS.map(
      ([mode, title, key]): Command => ({
        id: `align-${mode}`,
        title,
        group: "Arrange",
        shortcuts: [key],
        enabled: () => align().kind === "absolute",
        run: () => {
          const ops = ctx.measure ? alignOps(align(), ctx.editing, ctx.measure, mode) : null;
          if (ops?.length) ctx.apply(ops);
        },
      }),
    ),
    ...(["horizontal", "vertical"] as const).map(
      (axis): Command => ({
        id: `distribute-${axis}`,
        title: `Distribute ${axis}ly`,
        group: "Arrange",
        shortcuts: [axis === "horizontal" ? "Alt+Shift+H" : "Alt+Shift+V"],
        enabled: () => {
          const s = align();
          return s.kind === "absolute" && s.canDistribute;
        },
        run: () => {
          const ops = ctx.measure ? distributeOps(align(), ctx.editing, ctx.measure, axis) : null;
          if (ops?.length) ctx.apply(ops);
        },
      }),
    ),
    {
      id: "toggle-hidden",
      title: `Hide or show on ${BREAKPOINT_LABEL[ctx.editing]}`,
      group: "Arrange",
      shortcuts: ["Mod+Shift+H"],
      enabled: () => Boolean(hideOps()?.length),
      run: () => {
        const ops = hideOps();
        if (ops?.length) ctx.apply(ops);
      },
    },
    {
      id: "toggle-lock",
      title: "Lock or unlock",
      group: "Arrange",
      shortcuts: ["Mod+Shift+L"],
      enabled: () => Boolean(ctx.setLocked && lockFor()),
      run: () => {
        const r = lockFor();
        if (r) ctx.setLocked?.(r.ids, r.lock);
      },
    },
    {
      id: "toggle-absolute",
      title: "Toggle absolute position",
      group: "Arrange",
      enabled: () => Boolean(single() && single() !== ctx.pageRoot),
      run: () => {
        const id = single();
        if (!doc || !id) return;
        // Turning absolute on needs the rendered box; the inspector's Position switch does it.
        if (isAbsolute(doc, id, ctx.editing))
          ctx.apply([
            { op: "setProp", nodeId: id, breakpoint: ctx.editing, key: "position", value: "auto" },
          ]);
        else ctx.setRightTab("inspect");
      },
    },
    {
      id: "zoom-in",
      title: "Zoom in",
      group: "View",
      shortcuts: ["Mod+Plus"],
      run: () => ctx.canvas.current?.zoomIn(),
    },
    {
      id: "zoom-out",
      title: "Zoom out",
      group: "View",
      shortcuts: ["Mod+Minus"],
      run: () => ctx.canvas.current?.zoomOut(),
    },
    {
      id: "zoom-fit",
      title: "Zoom to fit",
      group: "View",
      shortcuts: ["Shift+1"],
      run: () => ctx.canvas.current?.fit(),
    },
    {
      id: "zoom-selection",
      title: "Zoom to selection",
      group: "View",
      shortcuts: ["Shift+2"],
      enabled: has,
      run: () => ctx.canvas.current?.zoomToNodes(ctx.editing, selection),
    },
    {
      id: "zoom-100",
      title: "Zoom to 100%",
      group: "View",
      shortcuts: ["Shift+0", "Mod+0"],
      run: () => ctx.canvas.current?.zoomTo(1),
    },
    { id: "view-design", title: "Design view", group: "View", run: () => ctx.setView("design") },
    { id: "view-code", title: "Code view", group: "View", run: () => ctx.setView("code") },
    // Code View follows the selection, so revealing is switching view with it kept (P6-3).
    {
      id: "reveal-in-code",
      title: "Reveal in code",
      group: "View",
      enabled: has,
      run: () => ctx.setView("code"),
    },
    {
      id: "reveal-in-design",
      title: "Reveal in design",
      group: "View",
      enabled: has,
      run: () => ctx.setView("design"),
    },
    ...(doc ? activeBreakpoints(doc.breakpoints) : (["desktop"] as BreakpointId[])).map(
      (bp, i): Command => ({
        id: `edit-${bp}`,
        title: `Edit ${BREAKPOINT_LABEL[bp]}`,
        group: "View",
        shortcuts: [`Alt+${i + 1}`],
        run: () => ctx.setBreakpoint(bp),
      }),
    ),
    ...(["pages", "layers", "components", "variables", "assets"] as const).map(
      (t): Command => ({
        id: `panel-${t}`,
        title: `Show ${t[0]?.toUpperCase()}${t.slice(1)}`,
        group: "View",
        run: () => ctx.setLeftTab(t),
      }),
    ),
    ...(["inspect", "agents", "history", "comments"] as const).map(
      (t): Command => ({
        id: `panel-${t}`,
        title: `Show ${t[0]?.toUpperCase()}${t.slice(1)}`,
        group: "View",
        run: () => ctx.setRightTab(t),
      }),
    ),
    {
      id: "add-page",
      title: "Add page",
      group: "Pages",
      enabled: () => Boolean(doc),
      run: () => {
        if (!doc) return;
        const r = addPageOps(doc, "New page");
        if (!ctx.apply(r.ops)) {
          ctx.openPage(r.pageId);
          ctx.setLeftTab("pages");
        }
      },
    },
    {
      id: "palette",
      title: "Command palette",
      group: "Help",
      shortcuts: ["Mod+K"],
      inInputs: true,
      run: ctx.openPalette,
    },
    {
      id: "play-animation",
      title: "Play animation",
      group: "View",
      enabled: () => Boolean(doc && selection.some((id) => doc.nodes[id]?.animation)),
      run: () => ctx.playAnimation?.(),
    },
    {
      id: "preview",
      title: "Preview",
      group: "View",
      enabled: () => Boolean(doc && ctx.openPreview),
      run: () => ctx.openPreview?.(),
    },
    {
      id: "publish",
      title: "Publish",
      group: "View",
      enabled: () => Boolean(doc && ctx.openPublish),
      run: () => ctx.openPublish?.(),
    },
    {
      id: "shortcuts",
      title: "Keyboard shortcuts",
      group: "Help",
      shortcuts: ["?", "Mod+/"],
      run: ctx.openShortcuts,
    },
    {
      id: "tour",
      title: "Take the tour",
      group: "Help",
      enabled: () => Boolean(ctx.openTour),
      run: () => ctx.openTour?.(),
    },
  ];
  return commands;
}
