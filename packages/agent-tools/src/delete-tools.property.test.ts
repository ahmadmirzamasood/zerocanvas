/**
 * Property test (P7-15): on random documents, delete_variables and delete_component leave a
 * valid document, and the transaction's inverse (one undo) restores it exactly.
 */
import { type ProjectDocument, validateDocument, varRefsInProps } from "@zerocanvas/model";
import { applyTransaction } from "@zerocanvas/ops";
import { canonical, choice, startDocs, transactionOps } from "@zerocanvas/ops/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pageOfNode, parentsOf, runTool } from "./index.ts";

const RUNS = Number(process.env.OPS_PROPERTY_RUNS ?? 200);
const limits = { pagesPerProject: 4 };

/** Applies the tool's ops, checks validity, undoes once and checks the doc is back. */
async function deleteAndUndo(doc: ProjectDocument, name: string, input: unknown) {
  let seq = 0;
  const result = await runTool(name, { doc, newId: () => `del${++seq}` }, input);
  expect(result.isError, result.text).toBeFalsy();
  const applied = applyTransaction(doc, result.ops ?? [], limits);
  expect(applied.ok, applied.ok ? "" : applied.error.message).toBe(true);
  if (!applied.ok) return null;
  expect(validateDocument(applied.doc).ok).toBe(true);
  const undo = applyTransaction(applied.doc, applied.inverse, limits);
  expect(undo.ok).toBe(true);
  if (undo.ok) expect(canonical(undo.doc)).toBe(canonical(doc));
  return applied.doc;
}

const isBound = (doc: ProjectDocument, id: string) =>
  Object.values(doc.nodes).some((n) =>
    Object.values(n.style).some((p) => p && varRefsInProps(p).some((r) => r.var === id)),
  );

describe("delete_variables and delete_component property test", () => {
  it(`keep documents valid and undo in one step over ${RUNS} random documents`, async () => {
    const seen = { boundVariables: 0, instances: 0, multiDeletes: 0 };
    await fc.assert(
      fc.asyncProperty(
        fc.nat(startDocs().length - 1),
        fc.array(fc.array(choice, { minLength: 1, maxLength: 3 }), { maxLength: 15 }),
        fc.nat(),
        async (start, transactions, pick) => {
          let doc = startDocs()[start] as ProjectDocument;
          for (const choices of transactions) {
            const r = applyTransaction(doc, transactionOps(doc, choices, limits), limits);
            if (r.ok) doc = r.doc;
          }
          // Most start documents have no components: make one from a random page layer.
          const parents = parentsOf(doc);
          const layers = Object.values(doc.nodes).filter(
            (n) => n.type !== "instance" && pageOfNode(doc, n.id, parents) && parents.has(n.id),
          );
          const layer = layers[pick % Math.max(layers.length, 1)];
          let made = 0;
          if (layer) {
            const created = await runTool(
              "create_component",
              { doc, newId: () => `made${++made}` },
              {
                nodeId: layer.id,
              },
            );
            const r = applyTransaction(doc, created.ops ?? [], limits);
            if (r.ok) doc = r.doc;
          }
          const vars = Object.keys(doc.variables);
          for (const id of vars) {
            if (isBound(doc, id)) seen.boundVariables++;
            const after = await deleteAndUndo(doc, "delete_variables", { variableIds: [id] });
            if (after) expect(after.variables[id]).toBeUndefined();
          }
          if (vars.length > 1) {
            seen.multiDeletes++;
            const some = vars.filter((_, i) => (pick >> i) & 1 || i === 0);
            await deleteAndUndo(doc, "delete_variables", { variableIds: some });
          }
          for (const id of Object.keys(doc.components)) {
            const instances = Object.values(doc.nodes).filter(
              (n) => n.type === "instance" && n.componentId === id,
            );
            seen.instances += instances.length;
            const after = await deleteAndUndo(doc, "delete_component", { componentId: id });
            if (!after) continue;
            expect(after.components[id]).toBeUndefined();
            for (const n of instances) expect(after.nodes[n.id]).toBeUndefined();
          }
        },
      ),
      { numRuns: RUNS },
    );
    // The documents must actually exercise the detach paths.
    expect(seen.boundVariables).toBeGreaterThan(RUNS / 4);
    expect(seen.instances).toBeGreaterThan(RUNS / 4);
    expect(seen.multiDeletes).toBeGreaterThan(RUNS / 4);
  }, 300_000);
});
