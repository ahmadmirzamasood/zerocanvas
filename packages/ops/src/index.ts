/** Operations on the design document: types, validation, transactions and inverses. */
export {
  type ApplyResult,
  applyDraft,
  applyTransaction,
  type OpError,
  type OpErrorCode,
  type OpLimits,
} from "./apply.ts";
export {
  deleteComponentOps,
  deleteVariableOps,
  detachFontOps,
  detachOps,
  FONT_PARTS,
  instancesOf,
  mergeStyle,
  valueAt,
  variantKey,
} from "./detach.ts";
export { diffOps } from "./diff.ts";
export { duplicateOps, parentsOf } from "./duplicate.ts";
export * from "./ops.ts";
export { countOps, describeCounts, type OpCounts, type SummaryKind } from "./summary.ts";
