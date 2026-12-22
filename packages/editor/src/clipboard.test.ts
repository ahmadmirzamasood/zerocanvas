import {
  type Asset,
  type ImageNode,
  type LinkNode,
  type Node,
  type ProjectDocument,
  templateDocument,
} from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import {
  assetsToCopy,
  clipboardText,
  copyPayload,
  copyRoots,
  pasteNotice,
  pasteOps,
  pasteTarget,
} from "./clipboard.ts";
import {
  type ClipboardPayload,
  clipboardPayloadSchema,
  decodeClipboardHtml,
  encodeClipboardHtml,
} from "./clipboard-payload.ts";
import { createComponentOps } from "./components.ts";
import { deleteOps } from "./gestures.ts";
import { createNodes } from "./insert.ts";
import { addPageOps } from "./pages.ts";
import { parentMap } from "./tree.ts";

const PROJECT = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
let n = 0;
const ids = () => `c${++n}`;

function commit(doc: ProjectDocument, ops: Op[]) {
  const r = applyTransaction(doc, ops, { pagesPerProject: 100 });
  if (!r.ok) throw new Error(r.error.message);
  return r.doc;
}

const landing = () => templateDocument("landing", { projectId: PROJECT, framework: "nextjs" });
const blank = () => templateDocument("blank", { projectId: PROJECT, framework: "nextjs" });
const home = (doc: ProjectDocument) => doc.pages[0]?.root as string;
const kids = (doc: ProjectDocument, id: string) => {
  const node = doc.nodes[id] as Node & { children?: string[] };
  return node.children ?? [];
};
const firstOf = <T extends Node["type"]>(doc: ProjectDocument, type: T) =>
  Object.values(doc.nodes).find((x) => x.type === type) as Extract<Node, { type: T }>;

/** Copies `roots` from `from`, pastes them into `to` the way the editor does. */
function paste(
  from: ProjectDocument,
  roots: string[],
  to: ProjectDocument,
  selection: string[] = [],
  copied: Record<string, Asset> = {},
) {
  const payload = copyPayload(from, roots) as ClipboardPayload;
  // What another tab reads back from the system clipboard.
  const html = encodeClipboardHtml(payload, clipboardText(payload)) as string;
  const back = decodeClipboardHtml(html) as ClipboardPayload;
  const target = pasteTarget(to, parentMap(to), home(to), selection, back);
  const r = pasteOps(to, back, target, ids, copied);
  if (!r) throw new Error("nothing to paste");
  return { ...r, doc: commit(to, r.ops), target };
}

const ASSET = {
  id: "asset1",
  name: "photo.png",
  mime: "image/png" as const,
  width: 800,
  height: 600,
  bytes: 1234,
  key: `assets/${"a".repeat(64)}.png`,
};

describe("copyRoots", () => {
  it("drops the page root and layers whose ancestor is selected, in tree order", () => {
    const doc = landing();
    const root = home(doc);
    const [a, b] = kids(doc, root) as [string, string];
    const child = kids(doc, a)[0] as string;
    expect(copyRoots(doc, parentMap(doc), [b, child, a, root], root)).toEqual([a, b]);
  });
});

describe("paste in the same project", () => {
  it("pastes a copy with fresh ids after the copied layer, and the document stays valid", () => {
    const doc = landing();
    const section = kids(doc, home(doc))[0] as string;
    const before = Object.keys(doc.nodes).length;
    const r = paste(doc, [section], doc, [section]);
    const root = kids(r.doc, home(r.doc));
    expect(root[1]).toBe(r.roots[0]);
    expect(r.roots[0]).not.toBe(section);
    const size = (d: ProjectDocument, id: string): number =>
      1 + kids(d, id).reduce((s, c) => s + size(d, c), 0);
    expect(Object.keys(r.doc.nodes).length).toBe(before + size(doc, section));
    expect(r.variablesAdded + r.componentsAdded + r.placeholders + r.linksToUrls).toBe(0);
    expect(pasteNotice(r)).toBeNull();
  });

  it("pastes into the selected container, at the end", () => {
    const doc = landing();
    const [a, b] = kids(doc, home(doc)) as [string, string];
    const text = firstOf(doc, "text").id;
    const r = paste(doc, [text], doc, [b]);
    expect(kids(r.doc, b).at(-1)).toBe(r.roots[0]);
    expect(a).toBeTruthy();
  });

  it("keeps instances linked to the same component", () => {
    const doc0 = landing();
    const button = firstOf(doc0, "link").id;
    const made = createComponentOps(doc0, button, { component: "btn", instance: "inst1" });
    if (!made.ok) throw new Error(made.message);
    const doc = commit(doc0, made.ops);
    const r = paste(doc, ["inst1"], doc);
    const copy = r.doc.nodes[r.roots[0] as string];
    expect(copy?.type).toBe("instance");
    expect(copy?.type === "instance" && copy.componentId).toBe("btn");
    expect(Object.keys(r.doc.components)).toEqual(["btn"]);
  });

  it("cut then paste moves the layer; undo of the cut is one transaction", () => {
    const doc = landing();
    const root = home(doc);
    const [a] = kids(doc, root) as [string];
    const payload = copyPayload(doc, [a]) as ClipboardPayload;
    const cut = applyTransaction(doc, deleteOps([a], parentMap(doc)), { pagesPerProject: 100 });
    if (!cut.ok) throw new Error(cut.error.message);
    expect(cut.doc.nodes[a]).toBeUndefined();
    const undone = commit(cut.doc, cut.inverse);
    expect(kids(undone, root)).toEqual(kids(doc, root));
    const target = pasteTarget(cut.doc, parentMap(cut.doc), root, [], payload);
    const r = pasteOps(cut.doc, payload, target, ids);
    expect(r).not.toBeNull();
    commit(cut.doc, r?.ops ?? []);
  });

  it("never pastes a link inside a link", () => {
    const doc = landing();
    const link = firstOf(doc, "link");
    const r = paste(doc, [link.id], doc, [link.id]);
    const parent = parentMap(r.doc).get(r.roots[0] as string) as string;
    expect(r.doc.nodes[parent]?.type).toBe("frame");
  });
});

describe("paste into another project", () => {
  it("adds missing variables, or binds to one with the same CSS name and type", () => {
    const from = landing();
    const section = kids(from, home(from))[0] as string;
    const into = paste(from, [section], blank());
    expect(into.variablesAdded).toBeGreaterThan(0);
    expect(Object.keys(into.doc.variables).length).toBe(into.variablesAdded);
    // A project that already has the same tokens under other ids binds to those.
    const tokensOnly = commit(
      blank(),
      Object.values(from.variables).map(
        (v): Op => ({ op: "upsertVariable", variable: { ...v, id: `t-${v.id}` } }),
      ),
    );
    const bound = paste(from, [section], tokensOnly);
    expect(bound.variablesAdded).toBe(0);
    expect(Object.keys(bound.doc.variables).sort()).toEqual(
      Object.keys(tokensOnly.variables).sort(),
    );
  });

  it("renames an added variable whose CSS name is taken by another type", () => {
    const from = landing();
    const color = Object.values(from.variables).find((v) => v.type === "color");
    if (!color) throw new Error("no color variable");
    const clash = commit(blank(), [
      {
        op: "upsertVariable",
        variable: {
          id: "sp",
          type: "spacing",
          name: "x",
          group: "",
          cssName: color.cssName,
          value: { desktop: 8 },
        },
      },
    ]);
    const text = commit(from, [
      {
        op: "setProp",
        nodeId: firstOf(from, "text").id,
        breakpoint: "desktop",
        key: "textColor",
        value: { var: color.id },
      },
    ]);
    const r = paste(text, [firstOf(text, "text").id], clash);
    const added = r.doc.variables[color.id];
    expect(added?.cssName).not.toBe(color.cssName);
  });

  it("adds missing components, with a unique name", () => {
    const doc0 = landing();
    const made = createComponentOps(doc0, firstOf(doc0, "link").id, {
      component: "btn",
      instance: "inst1",
    });
    if (!made.ok) throw new Error(made.message);
    const from = commit(doc0, made.ops);
    // Another project from the same template: the button's layer ids are taken there.
    const target = landing();
    const withText = commit(from, [
      {
        op: "setInstanceOverride",
        nodeId: "inst1",
        kind: "nodes",
        key: from.components.btn?.root as string,
        value: { hidden: { mobile: true } },
      },
    ]);
    const r = paste(withText, ["inst1"], target);
    expect(r.componentsAdded).toBe(1);
    expect(r.doc.components.btn?.name).toBe(from.components.btn?.name);
    // Pasting again links to the component added the first time.
    const again = paste(withText, ["inst1"], r.doc);
    expect(again.componentsAdded).toBe(0);
    const copy = again.doc.nodes[again.roots[0] as string];
    expect(copy?.type === "instance" && Object.keys(copy.overrides.nodes)).toEqual([
      again.doc.components.btn?.root,
    ]);
  });

  it("turns images without their file into placeholders, and page links into URLs", () => {
    const base = landing();
    const page = addPageOps(base, "About", null, ids);
    const withPage = commit(base, page.ops);
    const link = firstOf(withPage, "link");
    const section = parentMap(withPage).get(link.id) as string;
    const image = { ...createNodes("image", () => "img1")[0], assetId: ASSET.id } as ImageNode;
    const fill = { type: "image", assetId: ASSET.id, fit: "crop" };
    const from = commit(withPage, [
      { op: "upsertAsset", asset: ASSET },
      { op: "insertNodes", parentId: section, index: 0, nodes: [image] },
      { op: "setProp", nodeId: section, breakpoint: "desktop", key: "fill", value: fill },
      {
        op: "setNodeFields",
        nodeId: link.id,
        fields: { target: { type: "page", pageId: page.pageId } },
      },
    ]);
    // Same project: everything still resolves.
    const same = paste(from, [section], from);
    expect(same.placeholders + same.linksToUrls).toBe(0);
    // Another project: no file, no page.
    const r = paste(from, [section], blank());
    const pastedLink = r.doc.nodes[
      kids(r.doc, r.roots[0] as string).find((c) => r.doc.nodes[c]?.type === "link") as string
    ] as LinkNode;
    expect(pastedLink.target).toEqual({ type: "url", href: "/about" });
    expect(r.linksToUrls).toBe(1);
    const pastedImage = r.doc.nodes[kids(r.doc, r.roots[0] as string)[0] as string];
    expect(pastedImage?.type === "image" && pastedImage.assetId).toBeNull();
    expect(r.doc.nodes[r.roots[0] as string]?.style.desktop?.fill).toBeUndefined();
    expect(r.placeholders).toBe(2);
    expect(pasteNotice(r)).toContain("2 images from another project are now placeholders");
  });
});

describe("images from another project of the workspace (P4B-12)", () => {
  const OTHER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
  const other = () => templateDocument("blank", { projectId: OTHER, framework: "nextjs" });
  /** A section holding an image layer and an image fill, both on `ASSET`. */
  function withImages() {
    const base = landing();
    const section = kids(base, home(base))[0] as string;
    const image = { ...createNodes("image", () => "img1")[0], assetId: ASSET.id } as ImageNode;
    const fill = { type: "image", assetId: ASSET.id, fit: "crop" };
    const doc = commit(base, [
      { op: "upsertAsset", asset: { ...ASSET, alt: "A photo", folder: "Team" } },
      { op: "insertNodes", parentId: section, index: 0, nodes: [image] },
      { op: "setProp", nodeId: section, breakpoint: "desktop", key: "fill", value: fill },
    ]);
    return { doc, section };
  }

  it("names the assets the target lacks, only for a payload from another project", () => {
    const { doc, section } = withImages();
    const payload = copyPayload(doc, [section]) as ClipboardPayload;
    expect(payload.projectId).toBe(PROJECT);
    expect(assetsToCopy(other(), payload)).toEqual([ASSET.id]);
    // The same project, or a target that has the file already (by id or by stored file).
    expect(assetsToCopy(doc, payload)).toEqual([]);
    const sameFile = commit(other(), [
      { op: "upsertAsset", asset: { ...ASSET, id: "theirs", name: "same.png" } },
    ]);
    expect(assetsToCopy(sameFile, payload)).toEqual([]);
    // An older payload without a project can't name its source.
    const { projectId: _, ...older } = payload;
    expect(assetsToCopy(other(), older as ClipboardPayload)).toEqual([]);
  });

  it("pastes with the copied assets: one transaction adds them and the images keep their file", () => {
    const { doc, section } = withImages();
    // What the server answers: a new asset id in the target, the same stored file.
    const copied = { [ASSET.id]: { ...ASSET, id: "copy1" } };
    const r = paste(doc, [section], other(), [], copied);
    expect(r.placeholders).toBe(0);
    expect(r.ops[0]).toEqual({
      op: "upsertAsset",
      asset: { ...ASSET, id: "copy1", alt: "A photo", folder: "Team" },
    });
    expect(r.ops.filter((o) => o.op === "upsertAsset")).toHaveLength(1);
    const root = r.doc.nodes[r.roots[0] as string];
    expect(root?.style.desktop?.fill).toEqual({ type: "image", assetId: "copy1", fit: "crop" });
    const pastedImage = r.doc.nodes[kids(r.doc, r.roots[0] as string)[0] as string];
    expect(pastedImage?.type === "image" && pastedImage.assetId).toBe("copy1");
    expect(pasteNotice(r)).not.toContain("placeholder");
  });

  it("links to the target's asset for the same stored file, and says why one stayed a placeholder", () => {
    const { doc, section } = withImages();
    const sameFile = commit(other(), [
      { op: "upsertAsset", asset: { ...ASSET, id: "theirs", name: "same.png" } },
    ]);
    const r = paste(doc, [section], sameFile);
    expect(r.placeholders).toBe(0);
    expect(r.ops.some((o) => o.op === "upsertAsset")).toBe(false);
    const pastedImage = r.doc.nodes[kids(r.doc, r.roots[0] as string)[0] as string];
    expect(pastedImage?.type === "image" && pastedImage.assetId).toBe("theirs");

    const refused = paste(doc, [section], other());
    expect(refused.placeholders).toBe(2);
    expect(pasteNotice(refused, "Your plan allows files up to 5 MB.")).toContain(
      "2 images from another project are now placeholders (Your plan allows files up to 5 MB.)",
    );
  });
});

describe("clipboard payloads", () => {
  it("round-trips through clipboard HTML and carries the text for other apps", () => {
    const doc = landing();
    const payload = copyPayload(doc, [kids(doc, home(doc))[0] as string]) as ClipboardPayload;
    const html = encodeClipboardHtml(payload, clipboardText(payload)) as string;
    expect(decodeClipboardHtml(html)).toEqual(payload);
    expect(clipboardText(payload).length).toBeGreaterThan(0);
  });

  it("rejects HTML without a payload, broken base64, and invalid payloads", () => {
    expect(decodeClipboardHtml("<p>hello</p>")).toBeNull();
    expect(decodeClipboardHtml('<div data-zerocanvas-clipboard="!!!"></div>')).toBeNull();
    const bad = btoa(
      JSON.stringify({ format: "zerocanvas/layers", version: 1, roots: ["a"], nodes: [] }),
    );
    expect(decodeClipboardHtml(`<div data-zerocanvas-clipboard="${bad}"></div>`)).toBeNull();
    const doc = landing();
    const payload = copyPayload(doc, [firstOf(doc, "text").id]) as ClipboardPayload;
    const script = { ...payload, nodes: [{ ...payload.nodes[0], source: "<script>" }] };
    expect(clipboardPayloadSchema.safeParse(script).success).toBe(false);
    const dangling = btoa(JSON.stringify({ ...payload, roots: ["missing"] }));
    expect(decodeClipboardHtml(`<div data-zerocanvas-clipboard="${dangling}"></div>`)).toBeNull();
  });
});
