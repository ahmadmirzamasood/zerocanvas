/**
 * Restore drill (P10-7). Exports the local D1 database to SQL, restores it into an empty
 * database in a temporary folder, and checks that every table has the same row count.
 * It never touches a remote database. The production drill uses D1 Time Travel instead
 * (docs/runbooks/backups-and-monitoring.md).
 * Usage: `node scripts/backup-drill.ts` (after `pnpm db:migrate`; the dev server may be running).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const DB_NAME = "zerocanvas-dev";
const webDir = resolve(import.meta.dirname, "../apps/web");
const config = join(webDir, "wrangler.jsonc");
const wranglerBin = join(webDir, "node_modules/wrangler/bin/wrangler.js");
const work = mkdtempSync(join(tmpdir(), "zc-drill-"));
const dump = join(work, "backup.sql");
const restoreSql = join(work, "restore.sql");
const restoredState = join(work, "state");

function wrangler(args: string[]): string {
  // Node runs wrangler's entry directly: a Windows shell would split the SQL arguments.
  return execFileSync(process.execPath, [wranglerBin, ...args], {
    cwd: webDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

type D1Json = { results: Record<string, unknown>[] }[];

function query(sql: string, persistTo?: string): Record<string, unknown>[] {
  const args = ["d1", "execute", DB_NAME, "--local", "-c", config, "--json", "--command", sql];
  if (persistTo) args.push("--persist-to", persistTo);
  const out = wrangler(args);
  const parsed = JSON.parse(out.slice(out.indexOf("["))) as D1Json;
  return parsed[0]?.results ?? [];
}

const TABLES_SQL =
  "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%' and name not like 'd1_%' order by name";

function counts(persistTo?: string): Map<string, number> {
  const tables = query(TABLES_SQL, persistTo).map((r) => String(r.name));
  const result = new Map<string, number>();
  // D1 caps compound SELECTs at a few terms, so count a handful of tables per query.
  for (let i = 0; i < tables.length; i += 5) {
    const sql = tables
      .slice(i, i + 5)
      .map((t) => `select '${t}' as t, count(*) as n from "${t.replaceAll('"', '""')}"`)
      .join(" union all ");
    for (const r of query(sql, persistTo)) result.set(String(r.t), Number(r.n));
  }
  return result;
}

/**
 * `wrangler d1 export` interleaves each CREATE TABLE with its rows, so a row can name a table
 * that doesn't exist yet and the import fails ("no such table: main.users"). Move every CREATE
 * TABLE first and indexes last; rows keep their order, and foreign keys are checked at commit.
 */
function schemaFirst(sql: string): string {
  const tables: string[] = [];
  const rows: string[] = [];
  const indexes: string[] = [];
  let current: string[] = [];
  for (const line of sql.split("\n")) {
    current.push(line);
    if (!line.trimEnd().endsWith(";")) continue;
    const statement = current.join("\n");
    current = [];
    if (/^CREATE TABLE/i.test(statement)) tables.push(statement);
    else if (/^CREATE (UNIQUE )?INDEX/i.test(statement)) indexes.push(statement);
    else rows.push(statement);
  }
  if (current.join("").trim()) rows.push(current.join("\n"));
  return ["PRAGMA defer_foreign_keys = true;", ...tables, ...rows, ...indexes].join("\n");
}

const started = Date.now();
try {
  console.log(`▶ counting rows in the local ${DB_NAME}`);
  const before = counts();
  console.log(`▶ exporting to ${dump}`);
  wrangler(["d1", "export", DB_NAME, "--local", "-c", config, "--output", dump]);
  console.log(`  ${(statSync(dump).size / 1024).toFixed(1)} KB`);
  console.log("▶ restoring into an empty database");
  writeFileSync(restoreSql, schemaFirst(readFileSync(dump, "utf8")));
  wrangler([
    "d1",
    "execute",
    DB_NAME,
    "--local",
    "-c",
    config,
    "--persist-to",
    restoredState,
    "--file",
    restoreSql,
    "--yes",
  ]);
  const after = counts(restoredState);
  const problems: string[] = [];
  for (const [table, n] of before) {
    const m = after.get(table);
    if (m !== n) problems.push(`${table}: ${n} rows before, ${m ?? "missing"} after`);
  }
  const rows = [...before.values()].reduce((a, b) => a + b, 0);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (problems.length > 0) {
    console.error(`✗ restore differs:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ restored ${before.size} tables, ${rows} rows, all counts match (${seconds} s)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
