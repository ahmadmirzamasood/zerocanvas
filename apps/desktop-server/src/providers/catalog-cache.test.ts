import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_CATALOG, type ModelCatalogEntry } from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ModelDiscoveryCache, mergeProviderCatalog } from "./catalog-cache.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const RUNTIME_CLAUDE_ENTRY: ModelCatalogEntry = {
  slug: "claude-sonnet-5",
  label: "Claude Sonnet 5 (Live)",
  capabilities: {
    reasoningEffortLevels: [
      { value: "low", label: "Low" },
      { value: "high", label: "High", isDefault: true },
      { value: "ultrathink", label: "Ultrathink", controlSource: "prompt-prefix" },
    ],
    supportsFastMode: true,
    supportsThinkingToggle: true,
    promptInjectedEffortLevels: ["ultrathink"],
    contextWindowOptions: [],
    contextWindowTokens: 1_000_000,
  },
};

const NEW_CODEX_ENTRY: ModelCatalogEntry = {
  slug: "gpt-6.1-live",
  label: "GPT-6.1 Live",
  capabilities: {
    reasoningEffortLevels: [
      { value: "medium", label: "Medium", isDefault: true },
      { value: "ultra", label: "Ultra" },
    ],
    supportsFastMode: true,
    supportsThinkingToggle: false,
    promptInjectedEffortLevels: [],
    contextWindowOptions: [],
  },
};

describe("ModelDiscoveryCache", () => {
  it("merges discovered models over matching static slugs and appends new ones", () => {
    const mergedClaude = mergeProviderCatalog("claudeAgent", [RUNTIME_CLAUDE_ENTRY]);
    expect(mergedClaude[0]?.slug).toBe("claude-sonnet-5");
    expect(mergedClaude[0]?.label).toBe("Claude Sonnet 5 (Live)");
    expect(mergedClaude[0]?.capabilities.reasoningEffortLevels).toHaveLength(3);
    // Static claude-opus-5 remains as fallback.
    expect(mergedClaude.some((m) => m.slug === "claude-opus-5")).toBe(true);

    const mergedCodex = mergeProviderCatalog("codex", [NEW_CODEX_ENTRY]);
    expect(mergedCodex.map((m) => m.slug)).toEqual([
      ...DEFAULT_MODEL_CATALOG.codex.map((m) => m.slug),
      "gpt-6.1-live",
    ]);
  });

  it("tracks TTL, fingerprint invalidation, and persists/recovers on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-catalog-cache-"));
    tempDirs.push(dir);
    const cacheFilePath = join(dir, "models.json");

    let clock = 1_000_000;
    const cache = new ModelDiscoveryCache({ cacheFilePath, ttlMs: 10_000, now: () => clock });

    expect(cache.isFresh("codex", "bin:/usr/bin/codex:1.0.0")).toBe(false);
    cache.setDiscovered("codex", "bin:/usr/bin/codex:1.0.0", [NEW_CODEX_ENTRY]);

    expect(cache.isFresh("codex", "bin:/usr/bin/codex:1.0.0")).toBe(true);
    expect(cache.isFresh("codex", "bin:/usr/bin/codex:1.1.0")).toBe(false);
    expect(
      cache.getModels("codex", "bin:/usr/bin/codex:1.0.0").some((m) => m.slug === "gpt-6.1-live"),
    ).toBe(true);
    // Mismatched fingerprint falls back to static catalog.
    expect(
      cache.getModels("codex", "bin:/usr/bin/codex:1.1.0").some((m) => m.slug === "gpt-6.1-live"),
    ).toBe(false);

    // Reload from disk.
    const reloaded = new ModelDiscoveryCache({ cacheFilePath, ttlMs: 10_000, now: () => clock });
    expect(
      reloaded
        .getModels("codex", "bin:/usr/bin/codex:1.0.0")
        .some((m) => m.slug === "gpt-6.1-live"),
    ).toBe(true);

    // Expire TTL.
    clock += 11_000;
    expect(reloaded.isFresh("codex", "bin:/usr/bin/codex:1.0.0")).toBe(false);

    // Corrupt cache file falls back cleanly without throwing.
    writeFileSync(cacheFilePath, "{ not valid json", "utf8");
    const corrupt = new ModelDiscoveryCache({ cacheFilePath, now: () => clock });
    expect(corrupt.getModels("codex")).toEqual([...DEFAULT_MODEL_CATALOG.codex]);
  });
});
