/**
 * The real build container (T5 and the build time of P9-1). Needs Linux and Docker:
 * `ZEROCANVAS_CONTAINER_TESTS=1 pnpm exec vitest run workers/builder/test`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const repo = join(import.meta.dirname, "../../..");
const MINUTE = 60_000;
const harness = createTestHarness({
  workers: [{ configPath: join(import.meta.dirname, "wrangler.jsonc") }],
});

type Result = {
  ok: boolean;
  code?: string;
  /** Files the sandbox counted before archiving the site. */
  counted?: number;
  ms: number;
  log: string;
  files: string[];
  read: (path: string) => string;
};

async function build(
  fill: (dir: string) => void,
  {
    google,
    read,
    ...options
  }: {
    framework: "nextjs" | "astro";
    timeoutMs?: number;
    google?: "unreachable";
    read?: "late";
  },
): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), "zc-build-"));
  try {
    fill(dir);
    const source = execFileSync("tar", ["-C", dir, "-cf", "-", "."], { maxBuffer: 1 << 28 });
    const res = await harness.fetch("/", {
      method: "POST",
      body: source,
      headers: {
        "x-options": JSON.stringify(options),
        ...(google && { "x-google": google }),
        ...(read && { "x-read": read }),
      },
    });
    const site = Buffer.from(await res.arrayBuffer());
    const tar = (...args: string[]) =>
      execFileSync("tar", args, { input: site, encoding: "utf8", maxBuffer: 1 << 28 });
    const info = JSON.parse(decodeURIComponent(res.headers.get("x-result") ?? "{}"));
    const files = site.length ? tar("-tf", "-").split("\n").filter(Boolean) : [];
    // A site must never arrive with files missing (P9-1b).
    if (info.ok)
      expect(files.length, `${site.length} byte archive with: ${files.join(" ")}`).toBe(
        info.counted,
      );
    return { ...info, files, read: (path) => tar("-xOf", "-", `./${path}`) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A project without dependencies whose build runs `script`. */
const project = (script: string) => (dir: string) => {
  const name = { name: "hostile", version: "1.0.0" };
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ ...name, scripts: { build: script, postinstall: "touch /site/ran" } }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ ...name, lockfileVersion: 3, requires: true, packages: { "": name } }),
  );
  cpSync(join(import.meta.dirname, "hostile.mjs"), join(dir, "hostile.mjs"));
};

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

/** The fonts fixture with Inter swapped for Lora, a font no other build in this run asks for. */
const unseenFont = (framework: "nextjs" | "astro") => (dir: string) => {
  fixture("fonts", framework)(dir);
  const [file, from, to] =
    framework === "nextjs"
      ? ["app/layout.tsx", "Inter", "Lora"]
      : ["astro.config.mjs", '"Inter"', '"Lora"'];
  const path = join(dir, file);
  writeFileSync(path, readFileSync(path, "utf8").replaceAll(from, to));
};

describe.runIf(process.env.ZEROCANVAS_CONTAINER_TESTS === "1")("build container", () => {
  beforeAll(() => harness.listen().then(() => {}), 15 * MINUTE);
  afterAll(() => harness.close());

  it(
    "reaches only allowlisted hosts and has no secrets (T5)",
    async () => {
      const result = await build(project("node hostile.mjs"), { framework: "nextjs" });
      expect(result, result.log).toMatchObject({ ok: true });
      expect(result.files).toEqual(["./report.json"]);
      const { env, initEnv, ...report } = JSON.parse(result.read("report.json"));
      expect(report).toEqual({
        registry: 200,
        publish: 403,
        other: "blocked",
        otherPlain: "blocked",
        byAddress: "blocked",
        metadata: "blocked",
        rawHttp: "blocked",
        rawDns: "blocked",
        user: "node",
        shadow: "denied",
      });
      const secret = /token|secret|key|password|credential|cloudflare|auth/i;
      expect(env.filter((name: string) => secret.test(name))).toEqual([]);
      expect(initEnv === "denied" || !secret.test(initEnv)).toBe(true);
    },
    5 * MINUTE,
  );

  it(
    "kills a build that never ends (T5)",
    async () => {
      const started = Date.now();
      const result = await build(project('node -e "for(;;){}"'), {
        framework: "nextjs",
        timeoutMs: 15_000,
      });
      expect(result).toMatchObject({ ok: false, code: "TIMEOUT" });
      expect(Date.now() - started).toBeLessThan(60_000);
    },
    5 * MINUTE,
  );

  it(
    "reports a build that fails, with its log",
    async () => {
      const result = await build(project("echo it broke && exit 3"), { framework: "astro" });
      expect(result).toMatchObject({ ok: false, code: "BUILD_FAILED" });
      expect(result.log).toContain("it broke");
    },
    5 * MINUTE,
  );

  it(
    "hands over the whole site however late it is read (P9-1b)",
    async () => {
      const script = "mkdir out && head -c 64000000 /dev/zero > out/big.bin && echo hi > out/a.txt";
      const result = await build(project(script), { framework: "nextjs", read: "late" });
      expect(result, result.log).toMatchObject({ ok: true, counted: 2 });
      expect(result.files.sort()).toEqual(["./a.txt", "./big.bin"]);
      expect(result.read("big.bin").length).toBe(64_000_000);
    },
    5 * MINUTE,
  );

  it(
    "builds generated Next.js and Astro sites in under 90 seconds (p50)",
    async () => {
      const times: Record<string, number> = {};
      for (const framework of ["nextjs", "astro"] as const) {
        for (const name of ["template-landing", "template-saas", "fonts"]) {
          const result = await build(fixture(name, framework), { framework });
          expect(result, result.log).toMatchObject({ ok: true });
          expect(result.read("index.html")).toContain("<html");
          times[`${framework} ${name}`] = Math.round(result.ms / 1000);
        }
      }
      console.info("Build seconds", times);
      const sorted = Object.values(times).sort((a, b) => a - b);
      expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan(90);
    },
    30 * MINUTE,
  );

  it(
    "builds Google Fonts without reaching Google, from what earlier builds downloaded (P9-1a)",
    async () => {
      const fonts = (result: Result) => result.files.filter((f) => f.endsWith(".woff2")).sort();
      for (const framework of ["nextjs", "astro"] as const) {
        // Astro builds without a font it can't download, so the font files are checked too.
        const online = await build(fixture("fonts", framework), { framework });
        expect(online, online.log).toMatchObject({ ok: true });
        expect(fonts(online).length, `${online.files.join("\n")}\n${online.log}`).toBeGreaterThan(
          0,
        );

        const offline = await build(fixture("fonts", framework), {
          framework,
          google: "unreachable",
        });
        expect(offline, offline.log).toMatchObject({ ok: true });
        expect(fonts(offline), offline.log).toEqual(fonts(online));

        // Google really is out of reach: a font no build has downloaded is missing. next/font
        // fails the build; Astro leaves the font out.
        const unseen = await build(unseenFont(framework), { framework, google: "unreachable" });
        if (framework === "nextjs")
          expect(unseen, unseen.log).toMatchObject({ ok: false, code: "BUILD_FAILED" });
        else expect(fonts(unseen).length, unseen.log).toBeLessThan(fonts(offline).length);
      }
    },
    20 * MINUTE,
  );
});
