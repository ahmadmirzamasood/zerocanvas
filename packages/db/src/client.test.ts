import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { createDb, type D1Binding } from "./client.ts";

/** A D1 stand-in whose first `failures` calls fail with `message`. */
function flakyD1(failures: number, message: string) {
  let calls = 0;
  const answer = async <T>(value: T): Promise<T> => {
    calls += 1;
    if (calls <= failures) throw new Error(message);
    return value;
  };
  const statement = {
    bind: () => statement,
    run: () => answer({ success: true, results: [], meta: {} }),
    all: () => answer({ success: true, results: [], meta: {} }),
    raw: () => answer([]),
  };
  const d1 = {
    prepare: () => statement,
    batch: (statements: unknown[]) => {
      // The real binding only accepts its own statements.
      expect(statements.every((s) => s === statement)).toBe(true);
      return answer(statements.map(() => ({ success: true, results: [], meta: {} })));
    },
  };
  return { db: createDb(d1 as unknown as D1Binding), calls: () => calls };
}

const BUSY = "D1_ERROR: database is locked: SQLITE_BUSY";

describe("createDb with a locked database", () => {
  it("retries a statement", async () => {
    const { db, calls } = flakyD1(2, BUSY);
    await db.run(sql`select 1`);
    expect(calls()).toBe(3);
  });

  it("retries a batch", async () => {
    const { db, calls } = flakyD1(2, BUSY);
    await db.batch([db.run(sql`select 1`), db.run(sql`select 2`)]);
    expect(calls()).toBe(3);
  });

  it("doesn't retry other errors", async () => {
    const { db, calls } = flakyD1(1, "D1_ERROR: UNIQUE constraint failed: users.email");
    await expect(db.run(sql`select 1`)).rejects.toThrow();
    expect(calls()).toBe(1);
  });

  it("gives up when the database stays locked", async () => {
    const { db } = flakyD1(Number.POSITIVE_INFINITY, BUSY);
    await expect(db.run(sql`select 1`)).rejects.toThrow();
  });
});

// Locally the web app and each worker are separate processes with one database file (P11-18).
describe("three processes writing to one local database", () => {
  const rows = sqliteTable("busy_rows", {
    id: integer("id").primaryKey(),
    value: text("value").notNull(),
  });
  const dir = mkdtempSync(join(tmpdir(), "zc-busy-"));
  const open = () =>
    getPlatformProxy<{ DB: D1Binding }>({
      configPath: join(import.meta.dirname, "..", "test", "wrangler.jsonc"),
      persist: { path: dir },
      remoteBindings: false,
    });
  const proxies: Awaited<ReturnType<typeof open>>[] = [];
  beforeAll(async () => {
    // One at a time, each using the database once: processes that start together can lock each
    // other out while they set up the file, and then fail to start.
    for (let i = 0; i < 3; i++) {
      const proxy = await open();
      proxies.push(proxy);
      await createDb(proxy.env.DB).run(sql`select 1`);
    }
  }, 60_000);
  afterAll(async () => {
    await Promise.all(proxies.map((p) => p.dispose()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  it("applies every write once", async () => {
    const dbs = proxies.map((p) => createDb(p.env.DB));
    const [first] = dbs;
    if (!first) throw new Error("no database");
    await first.run(sql`create table busy_rows (id integer primary key, value text not null)`);
    const write = async (db: typeof first) => {
      const insert = () => db.insert(rows).values({ value: "x".repeat(20_000) });
      for (let i = 0; i < 20; i++) {
        await Promise.all([insert(), insert(), insert(), db.batch([insert(), insert()])]);
      }
    };
    await Promise.all(dbs.map(write));
    const [row] = await first.all<{ n: number }>(sql`select count(*) as n from busy_rows`);
    expect(row?.n).toBe(300);
  }, 60_000);
});
