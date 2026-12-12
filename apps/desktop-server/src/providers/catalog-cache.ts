/**
 * Local runtime model & effort discovery cache (P11-4, `DESKTOP_AGENTS.md §4.2`).
 *
 * Merges runtime-discovered CLI models on top of `@zerocanvas/protocol`'s static fallback catalog
 * and caches results per provider + fingerprint (binary path / version) with optional disk storage.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  AGENT_PROVIDERS,
  type AgentProvider,
  agentProviderSchema,
  DEFAULT_MODEL_CATALOG,
  type ModelCatalogEntry,
  modelCatalogEntrySchema,
} from "@zerocanvas/protocol";

const DEFAULT_TTL_MS = 15 * 60 * 1000;

type CachedProviderRecord = {
  fingerprint: string;
  updatedAt: number;
  discovered: ModelCatalogEntry[];
};

function parseCachedRecord(raw: unknown): CachedProviderRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.fingerprint !== "string" || obj.fingerprint.length === 0) return null;
  if (typeof obj.updatedAt !== "number" || !Number.isInteger(obj.updatedAt) || obj.updatedAt < 0) {
    return null;
  }
  if (!Array.isArray(obj.discovered)) return null;
  const discovered: ModelCatalogEntry[] = [];
  for (const item of obj.discovered) {
    const parsed = modelCatalogEntrySchema.safeParse(item);
    if (parsed.success) discovered.push(parsed.data);
  }
  return { fingerprint: obj.fingerprint, updatedAt: obj.updatedAt, discovered };
}

/**
 * Merges runtime-discovered models onto the curated static fallback catalog for a provider.
 * Discovered models override static entries sharing the same slug; new slugs are appended;
 * unmentioned static models remain available as deterministic fallbacks.
 */
export function mergeProviderCatalog(
  provider: AgentProvider,
  discovered: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  const validDiscovered: ModelCatalogEntry[] = [];
  const seenDiscovered = new Set<string>();

  for (const raw of discovered) {
    const parsed = modelCatalogEntrySchema.safeParse(raw);
    if (!parsed.success) continue;
    if (seenDiscovered.has(parsed.data.slug)) continue;
    seenDiscovered.add(parsed.data.slug);
    validDiscovered.push(parsed.data);
  }

  const bySlug = new Map<string, ModelCatalogEntry>();
  for (const entry of validDiscovered) {
    bySlug.set(entry.slug, entry);
  }

  const merged: ModelCatalogEntry[] = [];
  const emitted = new Set<string>();

  for (const staticEntry of DEFAULT_MODEL_CATALOG[provider]) {
    const replacement = bySlug.get(staticEntry.slug);
    merged.push(replacement ?? staticEntry);
    emitted.add(staticEntry.slug);
  }

  for (const entry of validDiscovered) {
    if (!emitted.has(entry.slug)) {
      merged.push(entry);
      emitted.add(entry.slug);
    }
  }

  return merged;
}

export type ModelDiscoveryCacheOptions = {
  cacheFilePath?: string;
  ttlMs?: number;
  now?: () => number;
};

export class ModelDiscoveryCache {
  private readonly cacheFilePath?: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<AgentProvider, CachedProviderRecord>();

  constructor(options: ModelDiscoveryCacheOptions = {}) {
    this.cacheFilePath = options.cacheFilePath;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  isFresh(provider: AgentProvider, fingerprint: string): boolean {
    const entry = this.entries.get(provider);
    if (!entry) return false;
    if (entry.fingerprint !== fingerprint) return false;
    return this.now() - entry.updatedAt < this.ttlMs;
  }

  getModels(provider: AgentProvider, fingerprint?: string): ModelCatalogEntry[] {
    const entry = this.entries.get(provider);
    if (!entry) return mergeProviderCatalog(provider, []);
    if (fingerprint !== undefined && entry.fingerprint !== fingerprint) {
      return mergeProviderCatalog(provider, []);
    }
    return mergeProviderCatalog(provider, entry.discovered);
  }

  setDiscovered(
    provider: AgentProvider,
    fingerprint: string,
    discovered: readonly ModelCatalogEntry[],
  ): ModelCatalogEntry[] {
    const validated: ModelCatalogEntry[] = [];
    for (const item of discovered) {
      const parsed = modelCatalogEntrySchema.safeParse(item);
      if (parsed.success) validated.push(parsed.data);
    }
    this.entries.set(provider, {
      fingerprint,
      updatedAt: this.now(),
      discovered: validated,
    });
    this.saveToDisk();
    return mergeProviderCatalog(provider, validated);
  }

  invalidate(provider?: AgentProvider): void {
    if (provider) {
      this.entries.delete(provider);
    } else {
      this.entries.clear();
    }
    this.saveToDisk();
  }

  getMergedCatalog(
    fingerprints?: Readonly<Partial<Record<AgentProvider, string>>>,
  ): Record<AgentProvider, ModelCatalogEntry[]> {
    const out = {} as Record<AgentProvider, ModelCatalogEntry[]>;
    for (const provider of AGENT_PROVIDERS) {
      out[provider] = this.getModels(provider, fingerprints?.[provider]);
    }
    return out;
  }

  private loadFromDisk(): void {
    if (!this.cacheFilePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.cacheFilePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const obj = raw as Record<string, unknown>;
      if (obj.version !== 1 || !obj.entries || typeof obj.entries !== "object") return;
      for (const [provider, rawRecord] of Object.entries(obj.entries as Record<string, unknown>)) {
        const p = agentProviderSchema.safeParse(provider);
        if (!p.success) continue;
        const record = parseCachedRecord(rawRecord);
        if (record) this.entries.set(p.data, record);
      }
    } catch {
      // Missing or corrupt cache falls back cleanly to the static catalog.
    }
  }

  private saveToDisk(): void {
    if (!this.cacheFilePath) return;
    try {
      const dir = dirname(this.cacheFilePath);
      mkdirSync(dir, { recursive: true });
      const entriesObj: Partial<Record<AgentProvider, CachedProviderRecord>> = {};
      for (const [provider, record] of this.entries.entries()) {
        entriesObj[provider] = record;
      }
      const payload = JSON.stringify({ version: 1, entries: entriesObj }, null, 2);
      const tmpPath = `${this.cacheFilePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, payload, "utf8");
      renameSync(tmpPath, this.cacheFilePath);
    } catch {
      // Disk cache is best-effort; in-memory state remains authoritative.
    }
  }
}
