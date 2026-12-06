/**
 * DIAGNOSTIC (temporary, P9-1a): why `next/font/google` sometimes fails inside the build
 * sandbox. Builds the fonts fixture many times, and probes the same font URLs from inside the
 * container (through the egress) and from the runner directly.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const repo = join(import.meta.dirname, "../../..");
const MINUTE = 60_000;
const harness = createTestHarness({
  workers: [{ configPath: join(import.meta.dirname, "wrangler.jsonc") }],
});

async function build(fill: (dir: string) => void, framework: "nextjs" | "astro") {
  const dir = mkdtempSync(join(tmpdir(), "zc-build-"));
  try {
    fill(dir);
    const source = execFileSync("tar", ["-C", dir, "-cf", "-", "."], { maxBuffer: 1 << 28 });
    const res = await harness.fetch("/", {
      method: "POST",
      body: source,
      headers: { "x-options": JSON.stringify({ framework }) },
    });
    const body = Buffer.from(await res.arrayBuffer());
    const info = JSON.parse(decodeURIComponent(res.headers.get("x-result") ?? "{}"));
    return { ...info, body };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fixture = (name: string, framework: "nextjs" | "astro") => (dir: string) => {
  cpSync(join(repo, "fixtures/compiler", name, "expected", framework, "files"), dir, {
    recursive: true,
  });
  const template = framework === "nextjs" ? "next" : "astro";
  cpSync(
    join(repo, "crates/compiler/templates", template, "package-lock.json"),
    join(dir, "package-lock.json"),
  );
};

const probeProject = (dir: string) => {
  const name = { name: "probe", version: "1.0.0" };
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ ...name, scripts: { build: "node fontprobe.mjs out/probe.json" } }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ ...name, lockfileVersion: 3, requires: true, packages: { "": name } }),
  );
  cpSync(join(import.meta.dirname, "fontprobe.mjs"), join(dir, "fontprobe.mjs"));
};

type Probe = { kind: string; status?: number; error?: string; ms: number; url: string };
const summarize = (label: string, results: Probe[]) => {
  const counts: Record<string, number> = {};
  for (const r of results) {
    const key = `${r.kind} ${r.status ?? r.error}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const slow = results.filter((r) => r.ms > 5000).length;
  console.info(`[diag] ${label}`, JSON.stringify({ counts, slow, n: results.length }));
  for (const r of results.filter((x) => x.error || (x.status ?? 0) >= 400).slice(0, 20))
    console.info(`[diag] ${label} bad`, JSON.stringify(r));
};

describe.runIf(process.env.ZEROCANVAS_CONTAINER_TESTS === "1")("font diagnostics", () => {
  beforeAll(() => harness.listen().then(() => {}), 15 * MINUTE);
  afterAll(() => harness.close());

  it(
    "probes Google Fonts from the runner directly",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "zc-probe-"));
      execFileSync("node", [join(import.meta.dirname, "fontprobe.mjs"), join(dir, "probe.json")], {
        env: { ...process.env, ROUNDS: "20" },
        stdio: "inherit",
      });
      summarize(
        "direct",
        JSON.parse(execFileSync("cat", [join(dir, "probe.json")], { encoding: "utf8" })),
      );
    },
    10 * MINUTE,
  );

  it(
    "probes Google Fonts from inside the container",
    async () => {
      const result = await build(probeProject, "nextjs");
      expect(result.ok, result.body.toString()).toBe(true);
      const json = execFileSync("tar", ["-xOf", "-", "./probe.json"], {
        input: result.body,
        encoding: "utf8",
        maxBuffer: 1 << 28,
      });
      summarize("container", JSON.parse(json));
    },
    10 * MINUTE,
  );

  it(
    "builds the fonts fixture many times",
    async () => {
      const outcomes: string[] = [];
      for (let i = 0; i < 15; i++) {
        const result = await build(fixture("fonts", "nextjs"), "nextjs");
        outcomes.push(result.ok ? `ok ${result.ms}` : `FAIL ${result.ms}`);
        if (!result.ok) console.info(`[diag] build ${i} failed, full log:\n${result.body}`);
      }
      console.info("[diag] fonts builds", JSON.stringify(outcomes));
    },
    40 * MINUTE,
  );
});
