// DIAGNOSTIC (temporary): fetches the fonts fixture's Google Fonts the way Turbopack does,
// all files at once, several rounds, and reports every status and error.
import { mkdirSync, writeFileSync } from "node:fs";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/104.0.0.0 Safari/537.36";
const CSS = [
  "https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap",
  "https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;700&display=swap",
];
const ROUNDS = Number(process.env.ROUNDS ?? 20);

const one = async (url) => {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.arrayBuffer();
    return { url, status: res.status, bytes: body.byteLength, ms: Date.now() - started };
  } catch (e) {
    const cause = e?.cause ? ` (${e.cause.code ?? ""} ${e.cause.message ?? e.cause})` : "";
    return { url, error: `${e?.name}: ${e?.message}${cause}`, ms: Date.now() - started };
  }
};

const results = [];
for (let round = 0; round < ROUNDS; round++) {
  const sheets = await Promise.all(CSS.map(one));
  results.push(...sheets.map((r) => ({ round, kind: "css", ...r })));
  const urls = new Set();
  for (const url of CSS) {
    const text = await fetch(url, { headers: { "user-agent": UA } })
      .then((r) => r.text())
      .catch(() => "");
    for (const m of text.matchAll(/url\((https:\/\/fonts\.gstatic\.com[^)]+)\)/g)) urls.add(m[1]);
  }
  // Turbopack asks for every face, and the same file appears once per weight.
  const faces = [...urls, ...urls];
  const files = await Promise.all(faces.map(one));
  results.push(...files.map((r) => ({ round, kind: "file", ...r })));
}

const out = process.argv[2] ?? "out/probe.json";
mkdirSync(out.split("/").slice(0, -1).join("/") || ".", { recursive: true });
writeFileSync(out, JSON.stringify(results));
