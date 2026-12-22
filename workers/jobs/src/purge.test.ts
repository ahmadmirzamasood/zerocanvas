import { describe, expect, it } from "vitest";
import { type PurgeBucket, purgeWorkspaceFiles } from "./purge.ts";

const WS = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
const OTHER = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c";

/** An in-memory bucket with R2's list semantics (prefix, limit, sorted keys). */
function bucket(keys: string[]): PurgeBucket & { keys: Set<string> } {
  const store = new Set(keys);
  return {
    keys: store,
    list: (async (opts?: R2ListOptions) => {
      const objects = [...store]
        .filter((k) => k.startsWith(opts?.prefix ?? ""))
        .sort()
        .slice(0, opts?.limit ?? 1000)
        .map((key) => ({ key }));
      return { objects, truncated: false, delimitedPrefixes: [] };
    }) as unknown as PurgeBucket["list"],
    delete: (async (k: string | string[]) => {
      for (const key of Array.isArray(k) ? k : [k]) store.delete(key);
    }) as PurgeBucket["delete"],
  };
}

describe("purgeWorkspaceFiles (T12, R2)", () => {
  it("deletes every file of the workspace, in pages, and nothing of another", async () => {
    const mine = Array.from({ length: 2345 }, (_, i) => `ws/${WS}/assets/${i}.png`);
    const theirs = [`ws/${OTHER}/assets/a.png`, `ws/${WS}x/near-miss.png`];
    const b = bucket([...mine, ...theirs, `ws/${WS}/builds/b/site/index.html`]);
    expect(await purgeWorkspaceFiles(b, async () => false, WS)).toEqual({ deleted: 2346 });
    expect([...b.keys].sort()).toEqual(theirs.sort());
  });

  it("refuses while the workspace still exists", async () => {
    const b = bucket([`ws/${WS}/assets/a.png`]);
    expect(await purgeWorkspaceFiles(b, async () => true, WS)).toEqual({
      refused: "WORKSPACE_EXISTS",
    });
    expect(b.keys.size).toBe(1);
  });
});
