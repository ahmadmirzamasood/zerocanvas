import { compile, initCompilerFromDisk } from "@zerocanvas/compiler-wasm/node";
import { templateDocument } from "@zerocanvas/model";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Compiled, codeClasses, createLiveOutput, OTHERS_EVERY } from "./use-compiled.ts";

beforeAll(() => initCompilerFromDisk());

describe("code classes", () => {
  for (const framework of ["nextjs", "astro"] as const) {
    it(`reads each layer's first class from the ${framework} output`, () => {
      const doc = templateDocument("landing", {
        projectId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
        framework,
      });
      const out = compile(doc);
      const classes = codeClasses(out.files, out.spans);
      const page = doc.pages[0];
      const body = page ? doc.nodes[page.root] : undefined;
      if (body?.type !== "frame") throw new Error("no body");
      expect(classes.get(body.id)).toBe("body");
      expect(body.children.map((id) => classes.get(id))).toEqual([
        "hero",
        "features",
        "call-to-action",
      ]);
      // Every rendered layer has one, and they are unique on the page.
      const values = [...classes.values()];
      expect(new Set(values).size).toBe(values.length);
    });
  }
});

describe("live output (P11-31)", () => {
  const output = (name: string, draft: boolean) =>
    ({ css: {}, draft, tokens: name }) as unknown as Compiled;
  let live: ReturnType<typeof createLiveOutput>;
  let edited: (string | undefined)[];
  let others: (string | undefined)[];
  beforeEach(() => {
    vi.useFakeTimers();
    live = createLiveOutput();
    edited = [];
    others = [];
    live.subscribe(() => edited.push(live.get()?.tokens));
    live.others.subscribe(() => others.push(live.others.get()?.tokens));
  });
  afterEach(() => vi.useRealTimers());

  it("gives the edited frame each draft and the other frames the newest now and then", () => {
    for (let i = 1; i <= 20; i++) {
      live.set(output(`draft ${i}`, true));
      vi.advanceTimersByTime(16);
    }
    expect(edited).toHaveLength(20);
    expect(others.length).toBeGreaterThan(1);
    expect(others.length).toBeLessThan(6);
  });

  it("gives every frame the last draft once the value rests", () => {
    live.set(output("first", true));
    live.set(output("last", true));
    vi.advanceTimersByTime(OTHERS_EVERY);
    expect(others.at(-1)).toBe("last");
  });

  it("gives every frame a saved document at once, and no older draft after it", () => {
    live.set(output("draft", true));
    live.set(output("newer draft", true));
    live.set(output("saved", false));
    expect(others.at(-1)).toBe("saved");
    const seen = others.length;
    vi.advanceTimersByTime(1000);
    expect(others).toHaveLength(seen);
  });
});
