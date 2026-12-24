import { defaultAnimation, templateDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import { beforeEach, describe, expect, it } from "vitest";
import { draftDocument } from "./draft.ts";
import { createLivePlay } from "./play.ts";

const doc = templateDocument("blank", {
  projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  framework: "nextjs",
});
const id = doc.pages[0]?.root as string;
const taking = (duration: number): Op[] => [
  { op: "setNodeFields", nodeId: id, fields: { animation: { ...defaultAnimation(), duration } } },
];

describe("playing an animation while it is edited (P11-30)", () => {
  let played: number[];
  let live: ReturnType<typeof createLivePlay>;
  /** The canvas gets the styles of the document with these ops. */
  const compiled = (ops: Op[]) => live.compiled({ source: draftDocument(doc, ops) });
  beforeEach(() => {
    played = [];
    live = createLivePlay((source, node) =>
      played.push(source.nodes[node]?.animation?.duration ?? 0),
    );
  });

  it("plays each value once its styles are there, and not again when it is saved", () => {
    live.preview(taking(700));
    expect(played).toEqual([]);
    compiled(taking(700));
    compiled(taking(700));
    live.saved(taking(700));
    compiled(taking(700));
    expect(played).toEqual([700]);
  });

  it("skips styles of an older value that arrive late", () => {
    live.preview(taking(100));
    live.preview(taking(1000));
    compiled(taking(100));
    expect(played).toEqual([]);
    compiled(taking(1000));
    expect(played).toEqual([1000]);
  });

  it("plays a choice that is saved without a preview", () => {
    live.saved(taking(800));
    compiled(taking(800));
    expect(played).toEqual([800]);
  });

  it("plays nothing after a cancel, an undo, or a change to something else", () => {
    live.preview(taking(700));
    live.preview(null);
    compiled(taking(700));
    live.saved(taking(800));
    live.saved([{ op: "setNodeFields", nodeId: id, fields: { name: "Page" } }]);
    compiled(taking(800));
    compiled([]);
    expect(played).toEqual([]);
  });

  it("plays the same value again in a later edit", () => {
    live.preview(taking(700));
    compiled(taking(700));
    live.saved(taking(700));
    // Undone elsewhere, then typed again.
    live.preview(taking(700));
    compiled(taking(700));
    expect(played).toEqual([700, 700]);
  });
});
