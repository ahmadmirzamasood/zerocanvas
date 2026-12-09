/**
 * Google Fonts answers earlier builds downloaded (P9-1a, SECURITY "Build sandbox"). Only
 * `BuildEgress` reaches it, and only with what Google sent: a build can't write to it, and can
 * read back only what it could have downloaded itself. Fonts are public, so one cache serves
 * every workspace.
 */
import { DurableObject } from "cloudflare:workers";
import { type CachedFont, type FontStore, gzipped } from "./egress.ts";

export class FontCache extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  /** `body` is gzipped (`gzipped` in egress.ts). */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS responses (
        key TEXT PRIMARY KEY, type TEXT, body BLOB NOT NULL, at INTEGER NOT NULL
      );
    `);
  }

  read(key: string): CachedFont | null {
    const [row] = this.sql
      .exec<CachedFont>("SELECT type, body, at FROM responses WHERE key = ?", key)
      .toArray();
    return row ? { type: row.type, body: row.body, at: row.at } : null;
  }

  write(key: string, font: CachedFont): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO responses (key, type, body, at) VALUES (?, ?, ?, ?)",
      key,
      font.type,
      font.body,
      font.at,
    );
  }
}

/** Spread over a few objects so no single one holds every font or serves every build. */
const SHARDS = 16;

export function fontStore(ns: DurableObjectNamespace<FontCache>): FontStore {
  const shard = async (key: string) => {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    return ns.getByName(`fonts-${(new Uint8Array(hash)[0] ?? 0) % SHARDS}`);
  };
  return gzipped({
    read: async (key) => (await shard(key)).read(key),
    write: async (key, font) => (await shard(key)).write(key, font),
  });
}
