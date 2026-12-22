/**
 * Duplicate (P7-10): copies keep everything but ids, land right after their originals, and
 * random duplicate sequences (mixed with other random ops) keep the document valid, with one
 * undo removing each duplicate.
 */
import { childrenOf, type Node, type ProjectDocument, validateDocument } from "@zerocanvas/model";
import { kitchenSink } from "@zerocanvas/model/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyTransaction } from "./apply.ts";
import { duplicateOps, parentsOf } from "./duplicate.ts";
import { choice, startDocs, transactionOps } from "./generator.ts";
import { canonical } from "./testing.ts";

const RUNS = Number(process.env.OPS_PROPERTY_RUNS ?? 300);
const limits = { pagesPerProject: 4 };

const counter = () => {
  let n = 0;
  return () => `dup${++n}`;
};

/** The subtree with ids replaced by their position, so a copy compares equal to its original. */
function shape(doc: ProjectDocument, id: string): unknown {
  const node = doc.nodes[id] as Node;
  const { id: _, ...rest } = node as Node & { children?: string[] };
  if ("children" in rest) rest.children = [] as string[];
  return { ...rest, kids: childrenOf(node).map((c) => shape(doc, c)) };
}

/** Layers that live under a parent (page or component layers, not roots). */
const childIds = (doc: ProjectDocument) => [...parentsOf(doc).keys()];

describe("duplicateOps", () => {
  it("keeps instances, variable bindings and animations, with fresh ids, after the original", () => {
    const doc = kitchenSink();
    const nodes = Object.values(doc.nodes);
    const parents = parentsOf(doc);
    const instance = nodes.find((n) => n.type === "instance" && parents.has(n.id));
    const animated = nodes.find((n) => "animation" in n && n.animation && parents.has(n.id));
    const bound = nodes.find((n) => parents.has(n.id) && JSON.stringify(n.style).includes('"var"'));
    const ids = [instance, animated, bound].map((n) => {
      expect(n, "kitchen sink covers this case").toBeDefined();
      return (n as Node).id;
    });
    for (const id of ids) {
      const { ops, copies } = duplicateOps(doc, parentsOf(doc), [id], counter());
      const result = applyTransaction(doc, ops, limits);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const copy = copies[0] as string;
      expect(copy).not.toBe(id);
      expect(shape(result.doc, copy)).toEqual(shape(doc, id));
      const siblings = childrenOf(result.doc.nodes[parents.get(id) as string] as Node);
      expect(siblings.indexOf(copy)).toBe(siblings.indexOf(id) + 1);
    }
  });

  it("places each copy after its own original, whatever order the ids come in", () => {
    const doc = kitchenSink();
    const parent = Object.values(doc.nodes).find((n) => childrenOf(n).length >= 3) as Node;
    const [a, b, c] = childrenOf(parent) as [string, string, string];
    const { ops, copies } = duplicateOps(doc, parentsOf(doc), [c, a, b, a], counter());
    expect(copies).toHaveLength(3);
    const result = applyTransaction(doc, ops, limits);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const kids = childrenOf(result.doc.nodes[parent.id] as Node);
    const [ca, cb, cc] = [copies[1], copies[2], copies[0]];
    expect(kids.slice(0, 6)).toEqual([a, ca, b, cb, c, cc]);
  });

  it("copies a layer once when its ancestor is copied too", () => {
    const doc = kitchenSink();
    const parent = Object.values(doc.nodes).find(
      (n) => childrenOf(n).length && parentsOf(doc).has(n.id),
    ) as Node;
    const child = childrenOf(parent)[0] as string;
    const { ops, copies } = duplicateOps(doc, parentsOf(doc), [child, parent.id], counter());
    expect(copies).toHaveLength(1);
    expect(ops).toHaveLength(1);
  });

  it("skips roots and unknown ids", () => {
    const doc = kitchenSink();
    const root = doc.pages[0]?.root as string;
    expect(duplicateOps(doc, parentsOf(doc), [root, "nope"], counter()).ops).toEqual([]);
  });

  it(`random duplicate sequences keep the doc valid and one undo removes each (${RUNS} runs)`, () => {
    let duplicated = 0;
    fc.assert(
      fc.property(
        fc.nat(startDocs().length - 1),
        fc.array(
          fc.oneof(
            fc.record({ dup: fc.array(fc.nat(), { minLength: 1, maxLength: 4 }) }),
            fc.record({ other: fc.array(choice, { minLength: 1, maxLength: 2 }) }),
          ),
          { minLength: 1, maxLength: 12 },
        ),
        (start, steps) => {
          let doc = startDocs()[start] as ProjectDocument;
          let n = 0;
          const newId = () => `d${++n}`;
          for (const step of steps) {
            const before = canonical(doc);
            let ops: ReturnType<typeof transactionOps>;
            if ("dup" in step) {
              const pool = childIds(doc);
              const ids = step.dup.map((i) => pool[i % Math.max(pool.length, 1)] as string);
              ops = duplicateOps(doc, parentsOf(doc), ids, newId).ops;
              if (!ops.length) continue;
            } else ops = transactionOps(doc, step.other, limits);
            const result = applyTransaction(doc, ops, limits);
            if ("dup" in step) {
              // A duplicate is always a valid transaction.
              expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
              duplicated++;
            }
            if (!result.ok) continue;
            expect(validateDocument(result.doc).ok).toBe(true);
            const undo = applyTransaction(result.doc, result.inverse, limits);
            expect(undo.ok).toBe(true);
            if (!undo.ok) return;
            expect(canonical(undo.doc)).toBe(before);
            doc = result.doc;
          }
        },
      ),
      { numRuns: RUNS },
    );
    expect(duplicated).toBeGreaterThan(RUNS);
  }, 300_000);
});
