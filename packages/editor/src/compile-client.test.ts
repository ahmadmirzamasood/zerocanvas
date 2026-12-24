import type { CompileOutput } from "@zerocanvas/compiler-wasm";
import { type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompileReply, CompileRequest } from "./compile-diff.ts";

/** A worker that answers only when told to, like one that is slower than the edits. */
class SlowWorker {
  static last: SlowWorker;
  onmessage: ((e: { data: CompileReply }) => void) | null = null;
  sent: CompileRequest[] = [];
  constructor() {
    SlowWorker.last = this;
  }
  postMessage(req: CompileRequest) {
    this.sent.push(req);
  }
  /** Finishes the oldest compile; its output names the document it compiled. */
  finish() {
    const req = this.sent.shift();
    if (!req) throw new Error("nothing to compile");
    const rest = { css: {}, id: req.doc.id } as unknown as Omit<CompileOutput, "files">;
    this.onmessage?.({
      data: {
        channel: req.channel,
        seq: req.seq,
        ok: true,
        diff: { changed: {}, removed: [] },
        rest,
        ms: 1,
      },
    });
  }
}

const base = templateDocument("blank", {
  projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  framework: "nextjs",
});
const named = (id: string): ProjectDocument => ({ ...base, id });

describe("compile client", () => {
  let client: typeof import("./compile-client.ts");
  let shown: string[];
  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("Worker", SlowWorker);
    client = await import("./compile-client.ts");
    shown = [];
    client.listenCompile("c", (r) =>
      shown.push(r.ok ? (r.output as unknown as { id: string }).id : r.message),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("skips results that a newer saved document has already replaced", () => {
    client.requestCompile("c", named("a"));
    client.requestCompile("c", named("b"));
    client.requestCompile("c", named("c"));
    SlowWorker.last.finish();
    expect(shown).toEqual([]);
    SlowWorker.last.finish();
    expect(shown).toEqual(["c"]);
  });

  it("says which document a result was compiled from", () => {
    const from: string[] = [];
    client.listenCompile("c", (r) => from.push(r.ok ? r.doc.id : r.message));
    client.requestCompile("c", named("1"), { draft: true });
    client.requestCompile("c", named("2"), { draft: true });
    SlowWorker.last.finish();
    SlowWorker.last.finish();
    expect(from).toEqual(["1", "2"]);
  });

  it("shows every compiled draft while a value is dragged faster than it compiles", () => {
    client.requestCompile("c", named("1"), { draft: true });
    client.requestCompile("c", named("2"), { draft: true });
    client.requestCompile("c", named("3"), { draft: true });
    SlowWorker.last.finish();
    expect(shown).toEqual(["1"]);
    client.requestCompile("c", named("4"), { draft: true });
    SlowWorker.last.finish();
    expect(shown).toEqual(["1", "3"]);
  });

  it("doesn't show an old draft once the saved document is waiting", () => {
    client.requestCompile("c", named("draft"), { draft: true });
    client.requestCompile("c", named("saved"));
    SlowWorker.last.finish();
    expect(shown).toEqual([]);
    SlowWorker.last.finish();
    expect(shown).toEqual(["saved"]);
  });

  it("tells every listener whether a result is a draft", () => {
    const seen: string[] = [];
    const stop = client.listenCompile("c", (r) => seen.push(`${r.draft}`));
    client.requestCompile("c", named("1"), { draft: true });
    SlowWorker.last.finish();
    client.requestCompile("c", named("2"));
    SlowWorker.last.finish();
    expect(seen).toEqual(["true", "false"]);
    expect(shown).toEqual(["1", "2"]);
    stop();
    client.requestCompile("c", named("3"));
    SlowWorker.last.finish();
    expect(seen).toHaveLength(2);
    expect(shown).toEqual(["1", "2", "3"]);
  });

  it("reports a draft that ends on the saved document as saved", () => {
    const seen: boolean[] = [];
    client.listenCompile("c", (r) => seen.push(r.draft));
    // A value that can't be saved draws the document itself (`draftDocument`).
    const doc = named("same");
    client.requestCompile("c", doc, { draft: true });
    SlowWorker.last.finish();
    client.requestCompile("c", doc);
    expect(SlowWorker.last.sent).toEqual([]);
    expect(seen).toEqual([true, false]);
  });
});
