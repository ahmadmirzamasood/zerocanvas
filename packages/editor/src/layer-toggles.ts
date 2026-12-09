/**
 * Hide and lock shortcuts for the selection (P4B-9), doing what the Layers panel's eye and lock
 * buttons do for one row. Hidden is a document field per breakpoint (an op, so one undo step);
 * locks are editor state kept per project (`useLocks`), so they never reach the document.
 */
import type { BreakpointId, Node, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { hiddenAt } from "./tree.ts";

/**
 * Hides the selection on `bp`, or shows it when every selected layer is already hidden there
 * (as a panel row would, `hidden[bp]` is written and the other breakpoints' settings kept).
 * Only layers whose state changes get an op. Null when there is no layer to toggle.
 */
export function hideToggleOps(
  doc: ProjectDocument,
  selection: readonly string[],
  bp: BreakpointId,
  pageRoot: string | null,
): Op[] | null {
  const nodes = selection
    .filter((id) => id !== pageRoot)
    .map((id) => doc.nodes[id])
    .filter((n): n is Node => Boolean(n));
  if (!nodes.length) return null;
  const hide = nodes.some((n) => !hiddenAt(doc, n, bp));
  return nodes
    .filter((n) => hiddenAt(doc, n, bp) !== hide)
    .map(
      (n): Op => ({
        op: "setNodeFields",
        nodeId: n.id,
        fields: { hidden: { ...n.hidden, [bp]: hide } },
      }),
    );
}

/** Locks the selection, or unlocks it when it is all locked already. Null without a layer. */
export function lockToggle(
  selection: readonly string[],
  locked: ReadonlySet<string> | undefined,
  pageRoot: string | null,
): { ids: string[]; lock: boolean } | null {
  const ids = selection.filter((id) => id !== pageRoot);
  if (!ids.length) return null;
  return { ids, lock: ids.some((id) => !locked?.has(id)) };
}
