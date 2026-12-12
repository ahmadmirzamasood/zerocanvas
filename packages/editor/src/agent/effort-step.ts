/**
 * Pure effort-bar stepping, keyboard slider navigation, and capability-driven selection helpers
 * for ZeroCanvas Desktop's in-editor agent composer (P11-2, `docs/engineering/DESKTOP_AGENTS.md §4.3`).
 */
import {
  type AgentModelSelection,
  type AgentProvider,
  CLAUDE_CODE_EFFORT_OPTIONS,
  type ClaudeCodeEffort,
  type ContextWindowOption,
  DEFAULT_MODEL_CATALOG,
  type EffortOption,
  GROK_REASONING_EFFORT_OPTIONS,
  type GrokReasoningEffort,
  type ModelCapabilities,
  type ModelCatalogEntry,
  OMP_THINKING_LEVEL_OPTIONS,
  type OmpThinkingLevel,
  PI_THINKING_LEVEL_OPTIONS,
  type PiThinkingLevel,
} from "@zerocanvas/protocol";

export const EFFORT_WHEEL_THRESHOLD_PX = 40;
export const EFFORT_WHEEL_GESTURE_GAP_MS = 250;

export type EffortWheelState = {
  /** Signed accumulated CSS pixels (+ increases effort, - decreases effort). */
  accumulator: number;
  lastTimestamp: number | null;
  lastDirection: -1 | 0 | 1;
};

export type EffortWheelOptions = {
  thresholdPx?: number;
  gestureGapMs?: number;
};

export type EffortWheelResult = {
  /** Signed number of effort steps to move (+ up, - down, 0 none). */
  steps: number;
  nextState: EffortWheelState;
};

export function createEffortWheelState(): EffortWheelState {
  return { accumulator: 0, lastTimestamp: null, lastDirection: 0 };
}

/**
 * Accumulates wheel / trackpad travel into discrete effort steps:
 * - 40 px CSS travel per step (configurable)
 * - 250 ms gesture gap resets accumulated travel
 * - Immediate direction reversal resets accumulated travel before applying the new delta
 * - Wheel up (`deltaY < 0`) steps up (+1); wheel down (`deltaY > 0`) steps down (-1)
 */
export function accumulateEffortWheel(
  state: EffortWheelState,
  deltaY: number,
  timestamp: number,
  options: EffortWheelOptions = {},
): EffortWheelResult {
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return { steps: 0, nextState: state };
  }
  const threshold = options.thresholdPx ?? EFFORT_WHEEL_THRESHOLD_PX;
  const gapMs = options.gestureGapMs ?? EFFORT_WHEEL_GESTURE_GAP_MS;
  const direction: -1 | 1 = deltaY < 0 ? 1 : -1;
  const signedDelta = -deltaY;

  const timedOut = state.lastTimestamp !== null && timestamp - state.lastTimestamp > gapMs;
  const reversed = state.lastDirection !== 0 && state.lastDirection !== direction;
  const base = timedOut || reversed ? 0 : state.accumulator;

  const total = base + signedDelta;
  const steps = Math.trunc(total / threshold);
  const remainder = total - steps * threshold;

  return {
    steps,
    nextState: {
      accumulator: remainder === 0 ? 0 : remainder,
      lastTimestamp: timestamp,
      lastDirection: direction,
    },
  };
}

export function clampEffortIndex(index: number, count: number): number {
  if (count <= 0) return -1;
  return Math.max(0, Math.min(count - 1, index));
}

/**
 * Maps slider keyboard navigation keys to the next effort index.
 * Returns `null` when the key is not a slider navigation key or the ladder is empty.
 */
export function resolveEffortSliderKeyIndex(
  key: string,
  currentIndex: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  const current = clampEffortIndex(currentIndex, count);
  switch (key) {
    case "ArrowUp":
    case "ArrowRight":
      return Math.min(count - 1, current + 1);
    case "ArrowDown":
    case "ArrowLeft":
      return Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function modelKey(provider: AgentProvider, slug: string): string {
  return `${provider}:${slug}`;
}

export const EMPTY_CAPABILITIES: ModelCapabilities = {
  reasoningEffortLevels: [],
  supportsFastMode: false,
  supportsThinkingToggle: false,
  promptInjectedEffortLevels: [],
  contextWindowOptions: [],
};

/**
 * Merges runtime-discovered models onto the static fallback catalog for a provider.
 * Runtime entries override static entries with the same slug and appear in runtime order first.
 */
export function mergedCatalogFor(
  provider: AgentProvider,
  runtimeCatalog?: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>,
): readonly ModelCatalogEntry[] {
  const staticEntries = DEFAULT_MODEL_CATALOG[provider];
  const runtimeEntries = runtimeCatalog?.[provider];
  if (!runtimeEntries || runtimeEntries.length === 0) return staticEntries;

  const seen = new Set<string>();
  const merged: ModelCatalogEntry[] = [];
  for (const entry of runtimeEntries) {
    if (seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    merged.push(entry);
  }
  for (const entry of staticEntries) {
    if (seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    merged.push(entry);
  }
  return merged;
}

export function findCatalogEntry(
  selection: AgentModelSelection,
  runtimeCatalog?: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>,
): ModelCatalogEntry | null {
  const entries = mergedCatalogFor(selection.provider, runtimeCatalog);
  return entries.find((m) => m.slug === selection.model) ?? null;
}

export function capabilitiesForSelection(
  selection: AgentModelSelection,
  runtimeCatalog?: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>,
): ModelCapabilities {
  return findCatalogEntry(selection, runtimeCatalog)?.capabilities ?? EMPTY_CAPABILITIES;
}

export function defaultEffortValue(levels: readonly EffortOption[]): string | null {
  if (levels.length === 0) return null;
  return levels.find((l) => l.isDefault)?.value ?? levels[0]?.value ?? null;
}

export function getSelectionEffort(selection: AgentModelSelection): string | null {
  switch (selection.provider) {
    case "claudeAgent":
      return selection.options?.effort ?? null;
    case "pi":
    case "omp":
      return selection.options?.thinkingLevel ?? null;
    case "opencode":
      return selection.options?.variant ?? null;
    case "codex":
    case "cursor":
    case "devin":
    case "antigravity":
    case "grok":
    case "droid":
      return selection.options?.reasoningEffort ?? null;
  }
}

export function resolveActiveEffortIndex(
  selection: AgentModelSelection,
  levels: readonly EffortOption[],
): number {
  if (levels.length === 0) return -1;
  const active = getSelectionEffort(selection);
  if (active) {
    const idx = levels.findIndex((l) => l.value === active);
    if (idx >= 0) return idx;
  }
  const fallback = defaultEffortValue(levels);
  if (fallback) {
    const idx = levels.findIndex((l) => l.value === fallback);
    if (idx >= 0) return idx;
  }
  return 0;
}

function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}

export function setSelectionEffort(
  selection: AgentModelSelection,
  value: string,
): AgentModelSelection {
  switch (selection.provider) {
    case "claudeAgent":
      if (!isOneOf(CLAUDE_CODE_EFFORT_OPTIONS, value)) return selection;
      return {
        ...selection,
        options: { ...selection.options, effort: value as ClaudeCodeEffort },
      };
    case "pi":
      if (!isOneOf(PI_THINKING_LEVEL_OPTIONS, value)) return selection;
      return {
        ...selection,
        options: { ...selection.options, thinkingLevel: value as PiThinkingLevel },
      };
    case "omp":
      if (!isOneOf(OMP_THINKING_LEVEL_OPTIONS, value)) return selection;
      return {
        ...selection,
        options: { ...selection.options, thinkingLevel: value as OmpThinkingLevel },
      };
    case "grok":
      if (!isOneOf(GROK_REASONING_EFFORT_OPTIONS, value)) return selection;
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value as GrokReasoningEffort },
      };
    case "opencode":
      return {
        ...selection,
        options: { ...selection.options, variant: value },
      };
    case "codex":
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value },
      };
    case "cursor":
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value },
      };
    case "devin":
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value },
      };
    case "antigravity":
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value },
      };
    case "droid":
      return {
        ...selection,
        options: { ...selection.options, reasoningEffort: value },
      };
  }
}

export function getSelectionFastMode(selection: AgentModelSelection): boolean {
  switch (selection.provider) {
    case "codex":
    case "claudeAgent":
    case "cursor":
    case "devin":
      return Boolean(selection.options?.fastMode);
    default:
      return false;
  }
}

export function setSelectionFastMode(
  selection: AgentModelSelection,
  enabled: boolean,
): AgentModelSelection {
  switch (selection.provider) {
    case "codex":
      return { ...selection, options: { ...selection.options, fastMode: enabled } };
    case "claudeAgent":
      return { ...selection, options: { ...selection.options, fastMode: enabled } };
    case "cursor":
      return { ...selection, options: { ...selection.options, fastMode: enabled } };
    case "devin":
      return { ...selection, options: { ...selection.options, fastMode: enabled } };
    default:
      return selection;
  }
}

export function getSelectionThinking(selection: AgentModelSelection): boolean {
  switch (selection.provider) {
    case "claudeAgent":
    case "cursor":
    case "devin":
      return selection.options?.thinking ?? true;
    default:
      return false;
  }
}

export function setSelectionThinking(
  selection: AgentModelSelection,
  enabled: boolean,
): AgentModelSelection {
  switch (selection.provider) {
    case "claudeAgent":
      return { ...selection, options: { ...selection.options, thinking: enabled } };
    case "cursor":
      return { ...selection, options: { ...selection.options, thinking: enabled } };
    case "devin":
      return { ...selection, options: { ...selection.options, thinking: enabled } };
    default:
      return selection;
  }
}

export function contextWindowOptionsFor(
  capabilities: ModelCapabilities,
): readonly ContextWindowOption[] {
  if (capabilities.autoCompactWindowOptions && capabilities.autoCompactWindowOptions.length > 0) {
    return capabilities.autoCompactWindowOptions;
  }
  return capabilities.contextWindowOptions;
}

export function getSelectionContextWindow(
  selection: AgentModelSelection,
  options: readonly ContextWindowOption[],
): string | null {
  let explicit: string | undefined;
  switch (selection.provider) {
    case "claudeAgent":
      explicit = selection.options?.autoCompactWindow ?? selection.options?.contextWindow;
      break;
    case "cursor":
    case "devin":
      explicit = selection.options?.contextWindow;
      break;
    default:
      explicit = undefined;
  }
  if (explicit && options.some((o) => o.value === explicit)) return explicit;
  return options.find((o) => o.isDefault)?.value ?? options[0]?.value ?? null;
}

export function setSelectionContextWindow(
  selection: AgentModelSelection,
  value: string,
): AgentModelSelection {
  switch (selection.provider) {
    case "claudeAgent": {
      const { contextWindow: _legacy, ...rest } = selection.options ?? {};
      return { ...selection, options: { ...rest, autoCompactWindow: value } };
    }
    case "cursor":
      return { ...selection, options: { ...selection.options, contextWindow: value } };
    case "devin":
      return { ...selection, options: { ...selection.options, contextWindow: value } };
    default:
      return selection;
  }
}

export function createSelectionForModel(
  provider: AgentProvider,
  slug: string,
  capabilities: ModelCapabilities,
): AgentModelSelection {
  const base = { provider, model: slug } as AgentModelSelection;
  const def = defaultEffortValue(capabilities.reasoningEffortLevels);
  return def ? setSelectionEffort(base, def) : base;
}
