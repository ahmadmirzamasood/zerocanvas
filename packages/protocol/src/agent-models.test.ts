import { describe, expect, it } from "vitest";
import {
  AGENT_PROVIDERS,
  agentModelSelectionSchema,
  DEFAULT_MODEL_CATALOG,
  effortOptionSchema,
  modelCapabilitiesFor,
  modelCapabilitiesSchema,
  normalizeAgentModelSelection,
  PROVIDER_DISPLAY_NAMES,
  providerOptionDescriptorSchema,
} from "./agent-models.ts";

describe("agent-models schemas", () => {
  it("validates effort options across all three control sources", () => {
    expect(effortOptionSchema.parse({ value: "high", label: "High", isDefault: true })).toEqual({
      value: "high",
      label: "High",
      isDefault: true,
    });
    expect(
      effortOptionSchema.parse({
        value: "max",
        label: "Max",
        controlSource: "provider-setting",
        apiEffortValue: "high",
      }),
    ).toMatchObject({ controlSource: "provider-setting", apiEffortValue: "high" });
    expect(
      effortOptionSchema.parse({
        value: "ultrathink",
        label: "Ultrathink",
        controlSource: "prompt-prefix",
      }),
    ).toMatchObject({ controlSource: "prompt-prefix" });
    // provider-setting requires apiEffortValue
    expect(
      effortOptionSchema.safeParse({
        value: "max",
        label: "Max",
        controlSource: "provider-setting",
      }).success,
    ).toBe(false);
    // api-effort forbids apiEffortValue
    expect(
      effortOptionSchema.safeParse({
        value: "high",
        label: "High",
        controlSource: "api-effort",
        apiEffortValue: "xhigh",
      }).success,
    ).toBe(false);
  });

  it("validates select and boolean provider option descriptors", () => {
    expect(
      providerOptionDescriptorSchema.parse({
        id: "serviceTier",
        label: "Service tier",
        type: "select",
        options: [{ id: "standard", label: "Standard", isDefault: true }],
        currentValue: "standard",
      }),
    ).toMatchObject({ type: "select" });
    expect(
      providerOptionDescriptorSchema.parse({
        id: "fastMode",
        label: "Fast mode",
        type: "boolean",
        currentValue: false,
      }),
    ).toMatchObject({ type: "boolean", currentValue: false });
  });

  it("ships a valid static fallback catalog and display names for every provider", () => {
    for (const provider of AGENT_PROVIDERS) {
      expect(PROVIDER_DISPLAY_NAMES[provider].length).toBeGreaterThan(0);
      const entries = DEFAULT_MODEL_CATALOG[provider];
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(modelCapabilitiesSchema.parse(entry.capabilities)).toEqual(entry.capabilities);
        expect(modelCapabilitiesFor(provider, entry.slug)).toEqual(entry.capabilities);
      }
    }
    expect(modelCapabilitiesFor("codex", "unknown-runtime-model")).toBeNull();
  });

  it("rejects unknown fields on strict model selections", () => {
    expect(
      agentModelSelectionSchema.safeParse({
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        options: { effort: "high" },
      }).success,
    ).toBe(true);
    expect(
      agentModelSelectionSchema.safeParse({
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("preserves runtime-discovered codex and droid effort strings", () => {
    const parsed = agentModelSelectionSchema.parse({
      provider: "codex",
      model: "gpt-6-astra",
      options: { reasoningEffort: "ultra", fastMode: true, serviceTier: "ultrafast" },
    });
    expect(parsed.provider).toBe("codex");
    if (parsed.provider === "codex") {
      expect(parsed.options?.reasoningEffort).toBe("ultra");
    }
    const droid = agentModelSelectionSchema.parse({
      provider: "droid",
      model: "droid-default",
      options: { reasoningEffort: "turbo-experimental" },
    });
    expect(droid.provider).toBe("droid");
    if (droid.provider === "droid") {
      expect(droid.options?.reasoningEffort).toBe("turbo-experimental");
    }
  });
});

describe("normalizeAgentModelSelection", () => {
  it("migrates legacy claudeAgent contextWindow to autoCompactWindow and resolves aliases", () => {
    const normalized = normalizeAgentModelSelection({
      provider: "claudeAgent",
      model: "  sonnet  ",
      options: {
        effort: "high",
        contextWindow: "200k",
      },
    });
    expect(normalized).toEqual({
      provider: "claudeAgent",
      model: "claude-sonnet-5",
      options: {
        effort: "high",
        autoCompactWindow: "200k",
      },
    });
  });

  it("keeps explicit autoCompactWindow over legacy contextWindow", () => {
    const normalized = normalizeAgentModelSelection({
      provider: "claudeAgent",
      model: "opus",
      options: {
        autoCompactWindow: "1m",
        contextWindow: "200k",
      },
    });
    expect(normalized).toEqual({
      provider: "claudeAgent",
      model: "claude-opus-5",
      options: { autoCompactWindow: "1m" },
    });
  });

  it("drops blank option values and returns null for invalid input", () => {
    expect(
      normalizeAgentModelSelection({
        provider: "codex",
        model: "gpt-6-astra",
        options: { reasoningEffort: "   " },
      }),
    ).toEqual({
      provider: "codex",
      model: "gpt-6-astra",
    });
    expect(normalizeAgentModelSelection({ provider: "unknown", model: "x" })).toBeNull();
    expect(normalizeAgentModelSelection({ provider: "codex", model: "   " })).toBeNull();
  });
});
