// Template Lighthouse audit (P10-6, PRD "Output quality"): builds the starter templates
// (landing, portfolio, saas) for Next.js and Astro, serves the static output and runs
// Lighthouse on every page. Each category (performance, accessibility, best practices, SEO)
// must score ≥ 90 as the median of three runs, because scores vary on shared CI machines. The
// animated landing template is audited by scripts/animation-check.ts.
//
//   node scripts/lighthouse-templates.ts [--frameworks nextjs,astro] [--templates a,b]
//     [--runs 3] [--out dir] [--work dir] [--skip-build]
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, relative } from "node:path";
import { parseArgs, promisify } from "node:util";
import { chromium } from "@playwright/test";

const repo = join(import.meta.dirname, "..");
// The blank template is left out: its page is empty, and Lighthouse can only score a page
// that paints something (it stops with NO_FCP).
const TEMPLATES = ["template-landing", "template-portfolio", "template-saas"];
const { values } = parseArgs({
  options: {
    frameworks: { type: "string", default: "nextjs,astro" },
    templates: { type: "string", default: TEMPLATES.join(",") },
    runs: { type: "string", default: "3" },
    out: { type: "string", default: join(repo, "lighthouse-report") },
    work: { type: "string", default: join(tmpdir(), "zerocanvas-lighthouse") },
    "skip-build": { type: "boolean", default: false },
  },
});
const LIGHTHOUSE = "lighthouse@13.6.0";
const MIN_SCORE = 90;
const RUNS = Number(values.runs);
const frameworks = (values.frameworks ?? "").split(",").filter(Boolean);
const templates = (values.templates ?? "").split(",").filter(Boolean);
const out = values.out as string;
const sitesDir = join(out, "sites");
mkdirSync(out, { recursive: true });

if (!values["skip-build"]) {
  for (const fw of frameworks) {
    execFileSync(
      process.execPath,
      [
        join(repo, "scripts", "build-fixtures.ts"),
        fw,
        "--only",
        templates.join(","),
        "--no-typecheck",
        "--dir",
        join(values.work as string, fw),
        "--keep-out",
        join(sitesDir, fw),
      ],
      { stdio: "inherit" },
    );
  }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".ico": "image/x-icon",
};
/** Serves a built site at the root of its own port (Next.js asset URLs are absolute). */
function serve(root: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/"));
    const base = join(root, path);
    const file = [base, `${base}.html`, join(base, "index.html")].find(
      (f) => f.startsWith(root) && existsSync(f) && statSync(f).isFile(),
    );
    if (!file) {
      res.writeHead(404).end("not found");
      return;
    }
    // What a static host sends: long caching for hashed assets, compression aside.
    const hashed = /\/(_next|_astro)\//.test(file.replaceAll("\\", "/"));
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      ...(hashed ? { "cache-control": "public, max-age=31536000, immutable" } : {}),
    });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    }),
  );
}

/** The site's pages as URL paths, from its HTML files (error pages left out). */
function pages(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (!name.startsWith("_")) walk(full);
      } else if (name.endsWith(".html") && !/404|_not-found/.test(full)) {
        const rel = relative(root, full).replaceAll("\\", "/");
        found.push(`/${rel.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, "")}`);
      }
    }
  };
  walk(root);
  return found.sort();
}

type Result = {
  framework: string;
  template: string;
  page: string;
  category: string;
  scores: number[];
  median: number;
  ok: boolean;
};
const results: Result[] = [];
// Lighthouse finds an installed Chrome (GitHub's ubuntu runners have one; Playwright's Chromium
// doesn't start under Lighthouse there). Elsewhere, fall back to Playwright's Chromium.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: local overrides, not CI inputs
const chromePath =
  process.env.CHROME_PATH ?? (process.env.CI ? undefined : chromium.executablePath());
const env = { ...process.env, ...(chromePath ? { CHROME_PATH: chromePath } : {}) };
const servers: Server[] = [];
try {
  for (const fw of frameworks) {
    for (const template of templates) {
      const root = join(sitesDir, fw, template);
      const { server, url } = await serve(root);
      servers.push(server);
      for (const page of pages(root)) {
        const scores: Record<string, number[]> = {};
        for (let run = 1; run <= RUNS; run++) {
          const slug = page === "/" ? "index" : page.slice(1).replaceAll("/", "-");
          const report = join(out, `${fw}-${template}-${slug}-${run}.json`);
          rmSync(report, { force: true });
          // Async: the static server lives in this process, and a synchronous child would
          // block it from answering.
          await promisify(execFile)(
            "npx",
            [
              "--yes",
              LIGHTHOUSE,
              new URL(page.slice(1), url).href,
              "--quiet",
              "--output=json",
              `--output-path=${report}`,
              "--chrome-flags=--headless=new",
              "--only-categories=performance,accessibility,best-practices,seo",
            ],
            { env, shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 },
          );
          const lh = JSON.parse(readFileSync(report, "utf8")) as {
            categories: Record<string, { score: number | null }>;
          };
          for (const [id, c] of Object.entries(lh.categories))
            scores[id] = [...(scores[id] ?? []), Math.round((c.score ?? 0) * 100)];
        }
        for (const [category, list] of Object.entries(scores)) {
          const median = [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
          const ok = median >= MIN_SCORE;
          results.push({ framework: fw, template, page, category, scores: list, median, ok });
          console.log(
            `${ok ? "ok  " : "FAIL"} ${fw}/${template}${page} ${category} ${list.join("/")}`,
          );
        }
      }
    }
  }
} finally {
  for (const s of servers) s.close();
}

writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} scores ≥ ${MIN_SCORE}`);
if (failed.length) {
  for (const f of failed)
    console.log(`FAIL ${f.framework}/${f.template}${f.page} ${f.category} median ${f.median}`);
  process.exit(1);
}
