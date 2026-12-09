/** Operations on the design document: types, validation, transactions and inverses. */
export {
  type ApplyResult,
  applyTransaction,
  type OpError,
  type OpErrorCode,
  type OpLimits,
} from "./apply.ts";
export { diffOps } from "./diff.ts";
export { duplicateOps, parentsOf } from "./duplicate.ts";
export * from "./ops.ts";
export { countOps, describeCounts, type OpCounts, type SummaryKind } from "./summary.ts";
