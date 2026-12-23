/**
 * Desktop local-agent model, capability, and reasoning-effort contracts (P11-1,
 * `docs/engineering/DESKTOP_AGENTS.md §4`). Shared by the desktop runtime, web app, and editor
 * composer so static fallback capabilities and live runtime-discovered models speak one schema.
 */
import { z } from "zod";

export const AGENT_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "devin",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "pi",
  "omp",
] as const;
export const agentProviderSchema = z.enum(AGENT_PROVIDERS);
export type AgentProvider = z.infer<typeof agentProviderSchema>;

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<AgentProvider, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  cursor: "Cursor",
  devin: "Devin",
  antigravity: "Antigravity",
  grok: "Grok Build",
  droid: "Droid",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "Oh My Pi",
};

/** What the user runs in a terminal to sign in. The last three open the agent, which then asks. */
export const PROVIDER_SIGN_IN_COMMANDS: Readonly<Partial<Record<AgentProvider, string>>> = {
  claudeAgent: "claude auth login",
  codex: "codex login",
  cursor: "cursor-agent login",
  grok: "grok login",
  opencode: "opencode auth login",
  devin: "devin",
  antigravity: "agy",
  droid: "droid",
};

export const CODEX_REASONING_EFFORT_OPTIONS = ["low", "medium", "high", "xhigh"] as const;
export const CLAUDE_API_EFFORT_OPTIONS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_PROMPT_MODE_OPTIONS = ["ultrathink"] as const;
export const CLAUDE_CODE_MODE_OPTIONS = ["ultracode"] as const;
export const CLAUDE_CODE_EFFORT_OPTIONS = [
  ...CLAUDE_API_EFFORT_OPTIONS,
  ...CLAUDE_PROMPT_MODE_OPTIONS,
  ...CLAUDE_CODE_MODE_OPTIONS,
] as const;
export type ClaudeCodeEffort = (typeof CLAUDE_CODE_EFFORT_OPTIONS)[number];

export const PI_THINKING_LEVEL_OPTIONS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVEL_OPTIONS)[number];

export const OMP_THINKING_LEVEL_OPTIONS = [
  "off",
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type OmpThinkingLevel = (typeof OMP_THINKING_LEVEL_OPTIONS)[number];

export const GROK_REASONING_EFFORT_OPTIONS = ["none", "low", "medium", "high", "xhigh"] as const;
export type GrokReasoningEffort = (typeof GROK_REASONING_EFFORT_OPTIONS)[number];

export const DROID_REASONING_EFFORT_OPTIONS = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const EFFORT_CONTROL_SOURCES = ["api-effort", "provider-setting", "prompt-prefix"] as const;
export type EffortControlSource = (typeof EFFORT_CONTROL_SOURCES)[number];

const nonEmpty = z.string().trim().min(1).max(128);

const effortOptionBase = {
  value: nonEmpty,
  label: nonEmpty,
  description: z.string().trim().min(1).max(240).optional(),
  isDefault: z.literal(true).optional(),
} as const;

export const effortOptionSchema = z.union([
  z.strictObject({
    ...effortOptionBase,
    controlSource: z.literal("api-effort").optional(),
  }),
  z.strictObject({
    ...effortOptionBase,
    controlSource: z.literal("provider-setting"),
    apiEffortValue: nonEmpty,
  }),
  z.strictObject({
    ...effortOptionBase,
    controlSource: z.literal("prompt-prefix"),
  }),
]);
export type EffortOption = z.infer<typeof effortOptionSchema>;

export const providerOptionChoiceSchema = z.strictObject({
  id: nonEmpty,
  label: nonEmpty,
  description: z.string().trim().min(1).max(240).optional(),
  isDefault: z.literal(true).optional(),
});
export type ProviderOptionChoice = z.infer<typeof providerOptionChoiceSchema>;

export const providerOptionDescriptorSchema = z.discriminatedUnion("type", [
  z.strictObject({
    id: nonEmpty,
    label: nonEmpty,
    description: z.string().trim().min(1).max(240).optional(),
    type: z.literal("select"),
    options: z.array(providerOptionChoiceSchema).min(1),
    currentValue: nonEmpty.optional(),
    promptInjectedValues: z.array(nonEmpty).optional(),
  }),
  z.strictObject({
    id: nonEmpty,
    label: nonEmpty,
    description: z.string().trim().min(1).max(240).optional(),
    type: z.literal("boolean"),
    currentValue: z.boolean().optional(),
  }),
]);
export type ProviderOptionDescriptor = z.infer<typeof providerOptionDescriptorSchema>;

export const contextWindowOptionSchema = z.strictObject({
  value: nonEmpty,
  label: nonEmpty,
  isDefault: z.literal(true).optional(),
});
export type ContextWindowOption = z.infer<typeof contextWindowOptionSchema>;

export const modelCapabilitiesSchema = z.strictObject({
  optionDescriptors: z.array(providerOptionDescriptorSchema).optional(),
  reasoningEffortLevels: z.array(effortOptionSchema),
  supportsFastMode: z.boolean(),
  supportsThinkingToggle: z.boolean(),
  promptInjectedEffortLevels: z.array(nonEmpty),
  contextWindowOptions: z.array(contextWindowOptionSchema),
  autoCompactWindowOptions: z.array(contextWindowOptionSchema).optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  variantOptions: z.array(effortOptionSchema).optional(),
  agentOptions: z.array(effortOptionSchema).optional(),
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const modelCatalogEntrySchema = z.strictObject({
  slug: nonEmpty,
  label: nonEmpty,
  capabilities: modelCapabilitiesSchema,
});
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

/** Per-provider typed model options. Open strings allow runtime-discovered effort values. */
export const codexModelOptionsSchema = z.strictObject({
  reasoningEffort: nonEmpty.optional(),
  fastMode: z.boolean().optional(),
  serviceTier: z.literal("ultrafast").optional(),
});
export type CodexModelOptions = z.infer<typeof codexModelOptionsSchema>;

export const claudeModelOptionsSchema = z.strictObject({
  thinking: z.boolean().optional(),
  effort: z.enum(CLAUDE_CODE_EFFORT_OPTIONS).optional(),
  fastMode: z.boolean().optional(),
  autoCompactWindow: nonEmpty.optional(),
  /** Legacy persisted field; `normalizeAgentModelSelection` migrates this to `autoCompactWindow`. */
  contextWindow: nonEmpty.optional(),
});
export type ClaudeModelOptions = z.infer<typeof claudeModelOptionsSchema>;

export const antigravityModelOptionsSchema = z.strictObject({
  reasoningEffort: nonEmpty.optional(),
});
export type AntigravityModelOptions = z.infer<typeof antigravityModelOptionsSchema>;

export const opencodeModelOptionsSchema = z.strictObject({
  variant: nonEmpty.optional(),
  agent: nonEmpty.optional(),
});
export type OpenCodeModelOptions = z.infer<typeof opencodeModelOptionsSchema>;

export const piModelOptionsSchema = z.strictObject({
  thinkingLevel: z.enum(PI_THINKING_LEVEL_OPTIONS).optional(),
});
export type PiModelOptions = z.infer<typeof piModelOptionsSchema>;

export const ompModelOptionsSchema = z.strictObject({
  thinkingLevel: z.enum(OMP_THINKING_LEVEL_OPTIONS).optional(),
});
export type OmpModelOptions = z.infer<typeof ompModelOptionsSchema>;

export const cursorModelOptionsSchema = z.strictObject({
  reasoningEffort: nonEmpty.optional(),
  fastMode: z.boolean().optional(),
  thinking: z.boolean().optional(),
  contextWindow: nonEmpty.optional(),
});
export type CursorModelOptions = z.infer<typeof cursorModelOptionsSchema>;

export const grokModelOptionsSchema = z.strictObject({
  reasoningEffort: z.enum(GROK_REASONING_EFFORT_OPTIONS).optional(),
});
export type GrokModelOptions = z.infer<typeof grokModelOptionsSchema>;

export const droidModelOptionsSchema = z.strictObject({
  reasoningEffort: nonEmpty.optional(),
});
export type DroidModelOptions = z.infer<typeof droidModelOptionsSchema>;

export const devinModelOptionsSchema = z.strictObject({
  reasoningEffort: nonEmpty.optional(),
  fastMode: z.boolean().optional(),
  thinking: z.boolean().optional(),
  contextWindow: nonEmpty.optional(),
  modelVariant: nonEmpty.optional(),
});
export type DevinModelOptions = z.infer<typeof devinModelOptionsSchema>;

export const providerModelOptionsSchema = z.strictObject({
  codex: codexModelOptionsSchema.optional(),
  claudeAgent: claudeModelOptionsSchema.optional(),
  cursor: cursorModelOptionsSchema.optional(),
  devin: devinModelOptionsSchema.optional(),
  antigravity: antigravityModelOptionsSchema.optional(),
  grok: grokModelOptionsSchema.optional(),
  droid: droidModelOptionsSchema.optional(),
  opencode: opencodeModelOptionsSchema.optional(),
  pi: piModelOptionsSchema.optional(),
  omp: ompModelOptionsSchema.optional(),
});
export type ProviderModelOptions = z.infer<typeof providerModelOptionsSchema>;

export const agentModelSelectionSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("codex"),
    model: nonEmpty,
    options: codexModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("claudeAgent"),
    model: nonEmpty,
    options: claudeModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("cursor"),
    model: nonEmpty,
    options: cursorModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("devin"),
    model: nonEmpty,
    options: devinModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("antigravity"),
    model: nonEmpty,
    options: antigravityModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("grok"),
    model: nonEmpty,
    options: grokModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("droid"),
    model: nonEmpty,
    options: droidModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("opencode"),
    model: nonEmpty,
    options: opencodeModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("pi"),
    model: nonEmpty,
    options: piModelOptionsSchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("omp"),
    model: nonEmpty,
    options: ompModelOptionsSchema.optional(),
  }),
]);
export type AgentModelSelection = z.infer<typeof agentModelSelectionSchema>;

const STANDARD_EFFORTS: readonly EffortOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium", isDefault: true },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
];

const CLAUDE_EFFORTS: readonly EffortOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High", isDefault: true },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
  { value: "ultrathink", label: "Ultrathink", controlSource: "prompt-prefix" },
];

const CODEX_EXTENDED_EFFORTS: readonly EffortOption[] = [
  ...STANDARD_EFFORTS,
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" },
];

const baseCapabilities = (overrides: Partial<ModelCapabilities> = {}): ModelCapabilities => ({
  reasoningEffortLevels: [...STANDARD_EFFORTS],
  supportsFastMode: false,
  supportsThinkingToggle: false,
  promptInjectedEffortLevels: [],
  contextWindowOptions: [],
  ...overrides,
});

/** Stands for "whatever the agent itself is set to use"; never sent to the agent as a model id. */
export function acpDefaultModelSlug(provider: AgentProvider): string {
  return `${provider}-default`;
}

/** Real model and effort lists come from the installed agent, so none are guessed here. */
const acpDefaultModel = (provider: AgentProvider): ModelCatalogEntry => ({
  slug: acpDefaultModelSlug(provider),
  label: "Default",
  capabilities: baseCapabilities({ reasoningEffortLevels: [] }),
});

/** Static fallback catalog; desktop runtime discovery merges live CLI models on top. */
export const DEFAULT_MODEL_CATALOG: Readonly<Record<AgentProvider, readonly ModelCatalogEntry[]>> =
  {
    codex: [
      {
        slug: "gpt-6-astra",
        label: "GPT-6 Astra",
        capabilities: baseCapabilities({
          reasoningEffortLevels: [...CODEX_EXTENDED_EFFORTS],
          supportsFastMode: true,
        }),
      },
      {
        slug: "gpt-5.4",
        label: "GPT-5.4",
        capabilities: baseCapabilities({ supportsFastMode: true }),
      },
    ],
    claudeAgent: [
      {
        slug: "claude-sonnet-5",
        label: "Claude Sonnet 5",
        capabilities: baseCapabilities({
          reasoningEffortLevels: [...CLAUDE_EFFORTS],
          supportsFastMode: true,
          supportsThinkingToggle: true,
          promptInjectedEffortLevels: ["ultrathink"],
          autoCompactWindowOptions: [
            { value: "200k", label: "200K", isDefault: true },
            { value: "1m", label: "1M" },
          ],
          contextWindowTokens: 1_000_000,
        }),
      },
      {
        slug: "claude-opus-5",
        label: "Claude Opus 5",
        capabilities: baseCapabilities({
          reasoningEffortLevels: [...CLAUDE_EFFORTS],
          supportsFastMode: true,
          supportsThinkingToggle: true,
          promptInjectedEffortLevels: ["ultrathink"],
          autoCompactWindowOptions: [
            { value: "200k", label: "200K", isDefault: true },
            { value: "1m", label: "1M" },
          ],
          contextWindowTokens: 1_000_000,
        }),
      },
    ],
    cursor: [acpDefaultModel("cursor")],
    devin: [acpDefaultModel("devin")],
    antigravity: [acpDefaultModel("antigravity")],
    grok: [acpDefaultModel("grok")],
    droid: [acpDefaultModel("droid")],
    opencode: [acpDefaultModel("opencode")],
    pi: [
      {
        slug: "pi-default",
        label: "Pi",
        capabilities: baseCapabilities({
          reasoningEffortLevels: PI_THINKING_LEVEL_OPTIONS.map((value) => ({
            value,
            label:
              value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1),
            ...(value === "medium" ? { isDefault: true as const } : {}),
          })),
        }),
      },
    ],
    omp: [
      {
        slug: "omp-default",
        label: "Oh My Pi",
        capabilities: baseCapabilities({
          reasoningEffortLevels: OMP_THINKING_LEVEL_OPTIONS.map((value) => ({
            value,
            label:
              value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1),
            ...(value === "auto" ? { isDefault: true as const } : {}),
          })),
        }),
      },
    ],
  };

const MODEL_ALIASES: Readonly<Partial<Record<AgentProvider, Readonly<Record<string, string>>>>> = {
  claudeAgent: {
    sonnet: "claude-sonnet-5",
    opus: "claude-opus-5",
  },
};

export function modelCapabilitiesFor(
  provider: AgentProvider,
  modelSlug: string,
): ModelCapabilities | null {
  const entry = DEFAULT_MODEL_CATALOG[provider].find((m) => m.slug === modelSlug);
  return entry ? entry.capabilities : null;
}

function cleanOptions(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > 0) out[k] = trimmed;
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalizes a persisted or draft model selection: resolves aliases, migrates legacy
 * `claudeAgent.contextWindow` to `autoCompactWindow`, drops blank strings, and validates.
 */
export function normalizeAgentModelSelection(raw: unknown): AgentModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const providerParsed = agentProviderSchema.safeParse(input.provider);
  if (!providerParsed.success) return null;
  const provider = providerParsed.data;
  if (typeof input.model !== "string") return null;
  const trimmedModel = input.model.trim();
  if (!trimmedModel) return null;
  const model = MODEL_ALIASES[provider]?.[trimmedModel] ?? trimmedModel;

  let options: Record<string, unknown> | undefined;
  if (input.options && typeof input.options === "object" && !Array.isArray(input.options)) {
    const rawOpts = { ...(input.options as Record<string, unknown>) };
    if (provider === "claudeAgent" && "contextWindow" in rawOpts) {
      if (rawOpts.autoCompactWindow === undefined) {
        rawOpts.autoCompactWindow = rawOpts.contextWindow;
      }
      delete rawOpts.contextWindow;
    }
    options = cleanOptions(rawOpts);
  }

  const candidate = options ? { provider, model, options } : { provider, model };
  const parsed = agentModelSelectionSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
