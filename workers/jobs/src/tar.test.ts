import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readTar, textFile, writeTar } from "./tar.ts";

const all = async (s: ReadableStream<Uint8Array>) =>
  new Uint8Array(await new Response(s).arrayBuffer());

/** The same bytes in awkward chunks. */
const chunked = (bytes: Uint8Array, n: number) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += n) c.enqueue(bytes.slice(i, i + n));
      c.close();
    },
  });

async function read(stream: ReadableStream<Uint8Array>) {
  const out: Record<string, string> = {};
  for await (const e of readTar(stream)) out[e.path] = await new Response(e.body).text();
  return out;
}

const long = `${"deep/".repeat(40)}index.html`;
const files = {
  "package.json": "{}",
  "empty.txt": "",
  "exact.txt": "x".repeat(512),
  "über/日本.txt": "unicode",
  [long]: "long path",
};
const sources = Object.entries(files).map(([p, t]) => textFile(p, t));

describe("tar", () => {
  it("round-trips empty, exact-block, unicode and long paths in any chunking", async () => {
    const bytes = await all(writeTar(sources));
    expect(bytes.length % 512).toBe(0);
    for (const n of [1, 7, 512, 5000]) expect(await read(chunked(bytes, n))).toEqual(files);
  });

  it("writes archives the tar command reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-tar-"));
    writeFileSync(join(dir, "a.tar"), await all(writeTar(sources)));
    const names = execFileSync("tar", ["-tf", "a.tar"], { cwd: dir, encoding: "utf8" });
    expect(names).toContain("package.json");
    expect(names).toContain(long);
    execFileSync("tar", ["-xf", "a.tar", "exact.txt"], { cwd: dir });
    expect(readFileSync(join(dir, "exact.txt"), "utf8")).toBe(files["exact.txt"]);
  });

  it("skips bodies nobody read, and links", async () => {
    const paths: string[] = [];
    for await (const e of readTar(writeTar(sources))) paths.push(e.path);
    expect(paths).toEqual(Object.keys(files));
    const bytes = await all(writeTar([textFile("a", "1"), textFile("b", "2")]));
    bytes[156] = "2".charCodeAt(0);
    expect(await read(chunked(bytes, 999))).toEqual({ b: "2" });
  });

  it("refuses a truncated archive", async () => {
    const bytes = await all(writeTar(sources));
    await expect(read(chunked(bytes.slice(0, 1800), 100))).rejects.toThrow("ended early");
  });

  it("refuses a file whose size changed", async () => {
    const bad = { path: "a", size: 5, body: new Uint8Array(3) };
    await expect(all(writeTar([bad]))).rejects.toThrow("changed size");
  });
});
