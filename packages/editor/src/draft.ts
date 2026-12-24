/**
 * A change that is still being made (P11-30): a value being typed, a field's prefix or a resize
 * handle being dragged. The canvas draws the document with these ops, but nothing is saved or
 * sent until the edit ends and the same ops are applied once.
 */
import type { ProjectDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";

/** A draft adds no pages; the plan's limits are checked when the change is applied. */
const NO_LIMITS = { pagesPerProject: Number.POSITIVE_INFINITY };

/**
 * `doc` with the unsaved `ops`, by the same rules as a real change. A value that couldn't be
 * saved isn't drawn either: the document stays as it is.
 */
export function draftDocument(doc: ProjectDocument, ops: readonly Op[]): ProjectDocument {
  const result = applyTransaction(doc, ops, NO_LIMITS);
  return result.ok ? result.doc : doc;
}
