/**
 * Align and distribute buttons (P4B-2), for several selected layers or one absolute layer.
 * Flow children get a pointer to their container's Align and Distribute instead.
 */
import type { AlignMode, DistributeAxis } from "@zerocanvas/layout";
import type { BreakpointId, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { Button } from "@zerocanvas/ui/components/button";
import {
  AlignCenterHorizontalIcon,
  AlignCenterVerticalIcon,
  AlignEndHorizontalIcon,
  AlignEndVerticalIcon,
  AlignHorizontalDistributeCenterIcon,
  AlignStartHorizontalIcon,
  AlignStartVerticalIcon,
  AlignVerticalDistributeCenterIcon,
  type LucideIcon,
} from "lucide-react";
import { alignOps, alignState, distributeOps } from "../align.ts";
import { measureLayer } from "../measure-dom.ts";
import type { ParentMap } from "../tree.ts";
import { Section } from "./fields.tsx";

const ALIGN: { mode: AlignMode; label: string; icon: LucideIcon; key: string }[] = [
  { mode: "left", label: "Align left", icon: AlignStartVerticalIcon, key: "Alt+A" },
  {
    mode: "center",
    label: "Align horizontal centers",
    icon: AlignCenterVerticalIcon,
    key: "Alt+H",
  },
  { mode: "right", label: "Align right", icon: AlignEndVerticalIcon, key: "Alt+D" },
  { mode: "top", label: "Align top", icon: AlignStartHorizontalIcon, key: "Alt+W" },
  {
    mode: "middle",
    label: "Align vertical centers",
    icon: AlignCenterHorizontalIcon,
    key: "Alt+V",
  },
  { mode: "bottom", label: "Align bottom", icon: AlignEndHorizontalIcon, key: "Alt+S" },
];
const DISTRIBUTE: { axis: DistributeAxis; label: string; icon: LucideIcon; key: string }[] = [
  {
    axis: "horizontal",
    label: "Distribute horizontally",
    icon: AlignHorizontalDistributeCenterIcon,
    key: "Alt+Shift+H",
  },
  {
    axis: "vertical",
    label: "Distribute vertically",
    icon: AlignVerticalDistributeCenterIcon,
    key: "Alt+Shift+V",
  },
];

function IconButton(props: {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <button
      type="button"
      aria-label={props.label}
      title={`${props.label} (${props.shortcut})`}
      disabled={props.disabled}
      onClick={props.onClick}
      className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40"
    >
      <Icon className="size-4" />
    </button>
  );
}

export function AlignSection(props: {
  doc: ProjectDocument;
  parents: ParentMap;
  selection: readonly string[];
  bp: BreakpointId;
  pageRoot: string;
  apply: (ops: Op[]) => void;
  onSelectionChange: (ids: string[]) => void;
}) {
  const state = alignState(props.doc, props.parents, props.selection, props.bp, props.pageRoot);
  if (state.kind === "none") return null;
  const measure = (id: string) => measureLayer(props.bp, id);
  if (state.kind !== "absolute") {
    // A single flow layer has nothing to align; say so only for a multi-selection.
    if (props.selection.length < 2) return null;
    return (
      <Section title="Align">
        <p className="text-[11px] text-muted-foreground">
          {state.kind === "mixed"
            ? "These layers are in different containers. Select layers that share a parent to align them."
            : "These layers follow their container's layout. Use its Align and Distribute to place them, or make them absolute."}
        </p>
        {state.kind === "flow" && state.parentId && state.parentId !== props.pageRoot ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 justify-self-start"
            onClick={() => props.onSelectionChange([state.parentId as string])}
          >
            Select container
          </Button>
        ) : null}
      </Section>
    );
  }
  const apply = (ops: Op[] | null) => {
    if (ops?.length) props.apply(ops);
  };
  return (
    <Section title={state.ids.length === 1 ? "Align to parent" : "Align"}>
      <div role="toolbar" aria-label="Align" className="flex flex-wrap items-center gap-0.5">
        {ALIGN.map((a) => (
          <IconButton
            key={a.mode}
            label={a.label}
            shortcut={a.key}
            icon={a.icon}
            onClick={() => apply(alignOps(state, props.bp, measure, a.mode))}
          />
        ))}
        {state.ids.length > 1 ? <span aria-hidden className="mx-1 h-4 w-px bg-border" /> : null}
        {state.ids.length > 1
          ? DISTRIBUTE.map((d) => (
              <IconButton
                key={d.axis}
                label={d.label}
                shortcut={d.key}
                icon={d.icon}
                disabled={!state.canDistribute}
                onClick={() => apply(distributeOps(state, props.bp, measure, d.axis))}
              />
            ))
          : null}
      </div>
    </Section>
  );
}
