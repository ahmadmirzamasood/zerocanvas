import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redact, redactLogs } from "./redact.ts";

const SECRET = "Abcdefgh1234567890ijklmnop";
// Assembled here so secret scanners don't flag the file.
const SAMPLES = [
  `sk-ant-api03-${SECRET}`,
  `ghs_${SECRET}`,
  `github_pat_${SECRET}`,
  `vcp_${SECRET}`,
  `authorization: Bearer ${SECRET}`,
  `cookie: session=${SECRET}; other=1`,
  `https://api.vercel.com/x?access_token=${SECRET}&a=1`,
  JSON.stringify({ access_token: SECRET, client_secret: SECRET }),
  JSON.stringify(JSON.stringify({ refreshToken: SECRET })),
  `eyJhbGciOiJIUzI1.${SECRET}.${SECRET}`,
  `-----BEGIN RSA PRIVATE KEY-----\n${SECRET}\n-----END RSA PRIVATE KEY-----`,
];

describe("log redaction (T7)", () => {
  it("removes credentials however they are logged", () => {
    const lines: unknown[][] = [];
    const write = (...args: unknown[]) => void lines.push(args);
    const target = { debug: write, info: write, log: write, warn: write, error: write };
    redactLogs(target);
    redactLogs(target);
    for (const s of SAMPLES) {
      target.info(s);
      target.error("failed", new Error(`HTTP 401 for ${s}`));
      target.error(new Error("outer", { cause: new Error(s) }));
      target.log({ request: { text: s }, cause: new Error(s) });
    }
    expect(lines).toHaveLength(SAMPLES.length * 4);
    const seen = lines.flat().map((v) => (v instanceof Error ? `${v.stack}${v.cause}` : v));
    expect(JSON.stringify(seen)).not.toContain(SECRET);
  });

  it("leaves ordinary logs alone", () => {
    for (const s of ["History retention", "build 0199a0b2 failed: TIMEOUT", "tokens used: 1200"])
      expect(redact(s)).toBe(s);
  });

  it("is on in the web app and every worker that can hold a token", () => {
    const repo = join(import.meta.dirname, "../../..");
    // These two hold no credentials at all.
    const none = new Set(["builder", "sites"]);
    const workers = readdirSync(join(repo, "workers")).filter((w) => !none.has(w));
    for (const file of [
      "apps/web/src/lib/server/context.ts",
      ...workers.map((w) => `workers/${w}/src/index.ts`),
    ])
      expect(readFileSync(join(repo, file), "utf8"), file).toMatch(/^redactLogs\(\);$/m);
  });
});
