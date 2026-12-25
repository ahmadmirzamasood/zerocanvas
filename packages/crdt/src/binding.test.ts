import { type ProjectDocument, validateDocument } from "@zerocanvas/model";
import { kitchenSink } from "@zerocanvas/model/testing";
import { validFixtures } from "@zerocanvas/model/testing/parity";
import { applyTransaction } from "@zerocanvas/ops";
import { canonical, choice, startDocs, transactionOps } from "@zerocanvas/ops/testing";
import fc from "fast-check";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { applyTransactionToLoro, documentToLoro, loroToDocument } from "./binding.ts";

const limits = { pagesPerProject: 4 };

function seeded(doc: ProjectDocument, peer = 1): LoroDoc {
  const loro = new LoroDoc();
  loro.setPeerId(peer);
  documentToLoro(loro, doc);
  return loro;
}

/** A second replica that starts from `source`'s current state. */
function replica(source: LoroDoc, peer: number): LoroDoc {
  const loro = new LoroDoc();
  loro.setPeerId(peer);
  loro.import(source.export({ mode: "snapshot" }));
  return loro;
}

function sync(a: LoroDoc, b: LoroDoc) {
  b.import(a.export({ mode: "update", from: b.oplogVersion() }));
  a.import(b.export({ mode: "update", from: a.oplogVersion() }));
}

function apply(loro: LoroDoc, ops: unknown[]) {
  const r = applyTransactionToLoro(loro, ops, limits);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
}

describe("uppercase colors", () => {
  // Agents often write #FFFFFF. Equal colors must be stored as equal strings.
  const cases: [string, unknown][] = [
    [
      "setProp",
      { op: "setProp", nodeId: "title", breakpoint: "desktop", key: "textColor", value: "#ABCDEF" },
    ],
    [
      "setProp (nested)",
      {
        op: "setProp",
        nodeId: "hero",
        breakpoint: "mobile",
        key: "fill",
        value: { type: "solid", color: "#ABCDEF" },
      },
    ],
    [
      "setInstanceOverride",
      {
        op: "setInstanceOverride",
        nodeId: "card",
        kind: "nodes",
        key: "cardTitle",
        value: { style: { desktop: { textColor: "#ABCDEF" } } },
      },
    ],
    [
      "insertNodes",
      {
        op: "insertNodes",
        parentId: "hero",
        index: 0,
        nodes: [
          {
            id: "up",
            type: "text",
            name: "",
            tag: "p",
            style: { desktop: { textColor: "#ABCDEF" } },
            content: [{ text: "Hi" }],
          },
        ],
      },
    ],
  ];

  it.each(cases)("%s stores lowercase", (_name, op) => {
    const loro = seeded(kitchenSink());
    const r = apply(loro, [op]);
    // Read the raw Loro data: `loroToDocument` could hide an unconverted value.
    const stored = JSON.stringify(loro.toJSON());
    expect(stored).toContain("#abcdef");
    expect(stored).not.toContain("#ABCDEF");
    expect(canonical(r.doc)).toBe(canonical(loroToDocument(loro)));
  });
});

describe("document ↔ Loro round trip", () => {
  it.each(Object.entries(validFixtures()))("%s survives seeding and reading back", (_name, doc) => {
    const loro = seeded(doc as ProjectDocument);
    expect(canonical(loroToDocument(loro))).toBe(canonical(doc));
  });

  it("survives a snapshot export and import", () => {
    const loro = seeded(kitchenSink());
    const copy = new LoroDoc();
    copy.import(loro.export({ mode: "snapshot" }));
    expect(canonical(loroToDocument(copy))).toBe(canonical(kitchenSink()));
  });

  it("sends only new changes in an update", () => {
    const a = seeded(kitchenSink());
    const b = replica(a, 2);
    apply(a, [
      { op: "setProp", nodeId: "title", breakpoint: "mobile", key: "fontSize", value: 20 },
    ]);
    const update = a.export({ mode: "update", from: b.oplogVersion() });
    expect(update.byteLength).toBeLessThan(a.export({ mode: "snapshot" }).byteLength / 4);
    b.import(update);
    expect(canonical(loroToDocument(b))).toBe(canonical(loroToDocument(a)));
    expect(loroToDocument(b).nodes.title?.style.mobile).toEqual({ fontSize: 20 });
  });

  it("matches applyTransaction for each op and drops empty overrides", () => {
    const loro = seeded(kitchenSink());
    const ops = [
      { op: "setProp", nodeId: "title", breakpoint: "tablet", key: "fontSize", value: 30 },
      { op: "resetProp", nodeId: "title", breakpoint: "tablet", key: "fontSize" },
      { op: "moveNode", nodeId: "title", parentId: "hero", index: 3 },
      { op: "setNodeFields", nodeId: "mail", fields: { ariaLabel: null, name: "Email" } },
      { op: "setInstanceOverride", nodeId: "card", kind: "props", key: "title" },
      { op: "setBreakpoint", breakpoint: "tablet", width: null },
      { op: "movePage", pageId: "about", index: 0 },
    ];
    const expected = applyTransaction(kitchenSink(), ops, limits);
    apply(loro, ops);
    expect(expected.ok && canonical(expected.doc)).toBe(canonical(loroToDocument(loro)));
  });

  it("refuses invalid ops without touching the Loro doc", () => {
    const loro = seeded(kitchenSink());
    const version = loro.oplogVersion().toJSON();
    const r = applyTransactionToLoro(loro, [{ op: "deleteNode", nodeId: "aboutBody" }], limits);
    expect(r.ok).toBe(false);
    expect(loro.oplogVersion().toJSON()).toEqual(version);
  });
});

describe("concurrent edits converge", () => {
  it("keeps both people's changes to different props of one layer", () => {
    const a = seeded(kitchenSink());
    const b = replica(a, 2);
    apply(a, [
      { op: "setProp", nodeId: "title", breakpoint: "desktop", key: "fontSize", value: 60 },
    ]);
    apply(b, [
      { op: "setProp", nodeId: "title", breakpoint: "desktop", key: "opacity", value: 0.5 },
    ]);
    sync(a, b);
    const doc = loroToDocument(a);
    expect(canonical(doc)).toBe(canonical(loroToDocument(b)));
    expect(doc.nodes.title?.style.desktop).toMatchObject({ fontSize: 60, opacity: 0.5 });
  });

  it("never duplicates a node that two people move to different parents", () => {
    const a = seeded(kitchenSink());
    const b = replica(a, 2);
    apply(a, [{ op: "moveNode", nodeId: "title", parentId: "aboutBody", index: 0 }]);
    apply(b, [{ op: "moveNode", nodeId: "title", parentId: "cta", index: 0 }]);
    sync(a, b);
    const doc = loroToDocument(a);
    expect(canonical(doc)).toBe(canonical(loroToDocument(b)));
    expect(validateDocument(doc).ok).toBe(true);
  });

  it("drops edits inside a subtree someone else deleted", () => {
    const a = seeded(kitchenSink());
    const b = replica(a, 2);
    apply(a, [{ op: "deleteNode", nodeId: "hero" }]);
    apply(b, [{ op: "setNodeFields", nodeId: "title", fields: { name: "Late edit" } }]);
    sync(a, b);
    const doc = loroToDocument(b);
    expect(doc.nodes.title).toBeUndefined();
    expect(canonical(doc)).toBe(canonical(loroToDocument(a)));
  });
});

describe("ids that name a built-in property", () => {
  const insert = (nodes: unknown[]) => ({ op: "insertNodes", parentId: "hero", index: 0, nodes });
  const frame = (id: string, children: string[]) => ({
    id,
    type: "frame",
    name: "",
    tag: "div",
    style: { desktop: {} },
    children,
  });

  // An op that got past the check changed the saved document before anything failed: a component
  // without a name or root, or half of a subtree.
  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "%s: refused ops leave the saved document as it was",
    (id) => {
      const loro = seeded(kitchenSink());
      const before = JSON.stringify(loro.toJSON());
      for (const op of [
        { op: "updateComponent", componentId: id, fields: { variants: {} } },
        { op: "deleteComponent", componentId: id },
        { op: "upsertVariable", variable: { ...kitchenSink().variables.brand, id } },
        insert([frame("f1", [id])]),
      ]) {
        expect(applyTransactionToLoro(loro, [op], limits).ok).toBe(false);
        loro.commit();
        expect(JSON.stringify(loro.toJSON())).toBe(before);
      }
      apply(loro, [{ op: "setNodeFields", nodeId: "title", fields: { name: "Still works" } }]);
      expect(Object.hasOwn(Object, "variants")).toBe(false);
      expect("variants" in {}).toBe(false);
    },
  );
});

describe("Loro binding property test", () => {
  it("matches applyTransaction and converges on a replica over 300 random runs", () => {
    fc.assert(
      fc.property(
        fc.nat(startDocs().length - 1),
        fc.array(fc.array(choice, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 12 }),
        (start, transactions) => {
          let doc = startDocs()[start] as ProjectDocument;
          const loro = seeded(doc);
          const peer = replica(loro, 2);
          for (const choices of transactions) {
            const ops = transactionOps(doc, choices, limits);
            const expected = applyTransaction(doc, ops, limits);
            const actual = applyTransactionToLoro(loro, ops, limits);
            expect(actual.ok).toBe(expected.ok);
            if (!expected.ok) continue;
            doc = expected.doc;
            expect(canonical(loroToDocument(loro))).toBe(canonical(doc));
          }
          peer.import(loro.export({ mode: "update", from: peer.oplogVersion() }));
          expect(canonical(loroToDocument(peer))).toBe(canonical(doc));
        },
      ),
      { numRuns: 300 },
    );
  }, 120_000);
});
