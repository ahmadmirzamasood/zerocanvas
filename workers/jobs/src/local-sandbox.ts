/**
 * Stands in for the build sandbox locally and in e2e tests (`ZEROCANVAS_BUILD_MOCK=1`), where
 * containers may not run: the generated project's pages, as plain text.
 */
import type { BuildResult } from "@zerocanvas/protocol";
import { readTar, textFile, writeTar } from "./tar.ts";

const PAGE = /^(?:app\/(?:(.*)\/)?page\.tsx|src\/pages\/(.*)\.astro)$/;

export async function localBuild(source: ReadableStream<Uint8Array>): Promise<BuildResult> {
  const pages = new Map<string, string>();
  for await (const file of readTar(source)) {
    const text = await new Response(file.body).text();
    const at = PAGE.exec(file.path);
    if (at) pages.set((at[1] ?? at[2]) || "index", text);
  }
  const words = (code: string) =>
    [...code.matchAll(/>\s*([^<>{}=;]*[A-Za-z][^<>{}=;]*?)\s*</g)].map((m) => `<p>${m[1]}</p>`);
  const site = [...pages].map(([path, code]) =>
    textFile(
      `${path}.html`,
      `<!doctype html><html><head><title>Local build</title></head><body>${words(code).join("")}</body></html>`,
    ),
  );
  return { ok: true, site: writeTar(site), files: site.length, bytes: 0, ms: 0, log: "local" };
}
