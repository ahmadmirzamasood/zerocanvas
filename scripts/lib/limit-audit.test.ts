/**
 * T11 (P10-3): docs/engineering/limit-audit.md must name every plan limit and feature, with the
 * server code that enforces it and a test, and every file it names must exist. A new limit
 * added to plans.ts without an audit row fails here.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLANS } from "../../packages/billing/src/plans.ts";

const root = join(import.meta.dirname, "..", "..");
const doc = readFileSync(join(root, "docs/engineering/limit-audit.md"), "utf8");

/** Table rows: `| \`key\` | enforced | evidence |`. */
const rows = new Map(
  doc
    .split("\n")
    .map((line) => /^\| `([A-Za-z]+)` \| (.+) \| (.+) \|$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => [m[1] as string, { enforced: m[2] as string, evidence: m[3] as string }]),
);

const keys = [...Object.keys(PLANS.free.limits), ...Object.keys(PLANS.free.features)].sort();

describe("plan limit audit (T11)", () => {
  it("has a row for every limit and feature, and no rows for keys that don't exist", () => {
    expect([...rows.keys()].sort()).toEqual(keys);
  });

  it("names server code and a test for each, and every named file exists", () => {
    for (const [key, row] of rows) {
      const files = [
        ...`${row.enforced} ${row.evidence}`.matchAll(/`([\w./[\]-]+\.(?:ts|tsx))`/g),
      ].map((m) => m[1] as string);
      expect(files.length, key).toBeGreaterThan(0);
      expect(row.evidence, key).toMatch(/\.(test|spec)\.ts|integration\.test\.ts/);
      for (const file of files) expect(existsSync(join(root, file)), `${key}: ${file}`).toBe(true);
    }
  });
});
