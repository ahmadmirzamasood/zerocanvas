import type { AgentModelSelection, ModelCatalogEntry } from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import {
  accumulateEffortWheel,
  capabilitiesForSelection,
  contextWindowOptionsFor,
  createEffortWheelState,
  createSelectionForModel,
  EFFORT_WHEEL_GESTURE_GAP_MS,
  EFFORT_WHEEL_THRESHOLD_PX,
  getSelectionContextWindow,
  getSelectionEffort,
  getSelectionFastMode,
  getSelectionThinking,
  mergedCatalogFor,
  resolveActiveEffortIndex,
  resolveEffortSliderKeyIndex,
  setSelectionContextWindow,
  setSelectionEffort,
  setSelectionFastMode,
  setSelectionThinking,
} from "./effort-step.ts";

describe("accumulateEffortWheel", () => {
  it("accumulates small wheel-up deltas and steps once per 40 px", () => {
    let state = createEffortWheelState();

    let r = accumulateEffortWheel(state, -15, 100);
    expect(r.steps).toBe(0);
    state = r.nextState;

    r = accumulateEffortWheel(state, -20, 140);
    expect(r.steps).toBe(0);
    state = r.nextState;

    // Total 45 px -> 1 step up, 5 px remainder.
    r = accumulateEffortWheel(state, -10, 180);
    expect(r.steps).toBe(1);
    expect(r.nextState.accumulator).toBe(5);
  });

  it("steps down on positive deltaY and handles multi-step bursts", () => {
    const start = createEffortWheelState();
    const r = accumulateEffortWheel(start, EFFORT_WHEEL_THRESHOLD_PX * 2 + 12, 100);
    expect(r.steps).toBe(-2);
    expect(r.nextState.accumulator).toBe(-12);
    expect(r.nextState.lastDirection).toBe(-1);
  });

  it("resets accumulated travel after the 250 ms gesture gap", () => {
    let state = createEffortWheelState();
    state = accumulateEffortWheel(state, -30, 100).nextState;
    expect(state.accumulator).toBe(30);

    // Exactly at the gap boundary (250 ms) still continues the gesture.
    const withinGap = accumulateEffortWheel(state, -10, 100 + EFFORT_WHEEL_GESTURE_GAP_MS);
    expect(withinGap.steps).toBe(1);

    // Past the gap (> 250 ms) discards prior 30 px.
    const pastGap = accumulateEffortWheel(state, -20, 100 + EFFORT_WHEEL_GESTURE_GAP_MS + 1);
    expect(pastGap.steps).toBe(0);
    expect(pastGap.nextState.accumulator).toBe(20);
  });

  it("resets immediately when scroll direction reverses", () => {
    let state = createEffortWheelState();
    state = accumulateEffortWheel(state, -35, 100).nextState;
    expect(state.accumulator).toBe(35);

    // Immediate reversal starts fresh from 0 instead of cancelling out +35 first.
    const reversed = accumulateEffortWheel(state, 40, 120);
    expect(reversed.steps).toBe(-1);
    expect(reversed.nextState.accumulator).toBe(0);
    expect(reversed.nextState.lastDirection).toBe(-1);
  });

  it("ignores zero and non-finite deltas", () => {
    const start = createEffortWheelState();
    expect(accumulateEffortWheel(start, 0, 100)).toEqual({ steps: 0, nextState: start });
    expect(accumulateEffortWheel(start, Number.NaN, 100)).toEqual({ steps: 0, nextState: start });
    expect(accumulateEffortWheel(start, Number.POSITIVE_INFINITY, 100)).toEqual({
      steps: 0,
      nextState: start,
    });
  });
});

describe("resolveEffortSliderKeyIndex", () => {
  it("handles arrow keys, Home, End, and clamping", () => {
    expect(resolveEffortSliderKeyIndex("ArrowUp", 1, 4)).toBe(2);
    expect(resolveEffortSliderKeyIndex("ArrowRight", 3, 4)).toBe(3);
    expect(resolveEffortSliderKeyIndex("ArrowDown", 2, 4)).toBe(1);
    expect(resolveEffortSliderKeyIndex("ArrowLeft", 0, 4)).toBe(0);
    expect(resolveEffortSliderKeyIndex("Home", 3, 4)).toBe(0);
    expect(resolveEffortSliderKeyIndex("End", 0, 4)).toBe(3);
  });

  it("returns null for unhandled keys or empty ladders", () => {
    expect(resolveEffortSliderKeyIndex("Enter", 1, 4)).toBeNull();
    expect(resolveEffortSliderKeyIndex("Escape", 1, 4)).toBeNull();
    expect(resolveEffortSliderKeyIndex("ArrowUp", 0, 0)).toBeNull();
  });
});

describe("capability and selection helpers", () => {
  it("merges runtime catalog entries ahead of static fallbacks without duplicates", () => {
    const runtime: ModelCatalogEntry[] = [
      {
        slug: "claude-sonnet-5",
        label: "Claude Sonnet 5 (Live)",
        capabilities: {
          reasoningEffortLevels: [{ value: "high", label: "High", isDefault: true }],
          supportsFastMode: true,
          supportsThinkingToggle: false,
          promptInjectedEffortLevels: [],
          contextWindowOptions: [],
        },
      },
      {
        slug: "claude-custom-preview",
        label: "Claude Custom",
        capabilities: {
          reasoningEffortLevels: [],
          supportsFastMode: false,
          supportsThinkingToggle: false,
          promptInjectedEffortLevels: [],
          contextWindowOptions: [],
        },
      },
    ];
    const merged = mergedCatalogFor("claudeAgent", { claudeAgent: runtime });
    expect(merged.map((m) => m.slug)).toEqual([
      "claude-sonnet-5",
      "claude-custom-preview",
      "claude-opus-5",
    ]);
    expect(merged[0]?.label).toBe("Claude Sonnet 5 (Live)");
  });

  it("reads and updates effort across provider option shapes", () => {
    const claude: AgentModelSelection = { provider: "claudeAgent", model: "claude-sonnet-5" };
    const updatedClaude = setSelectionEffort(claude, "ultrathink");
    expect(getSelectionEffort(updatedClaude)).toBe("ultrathink");
    // Invalid claude effort is ignored rather than producing invalid state.
    expect(setSelectionEffort(claude, "not-a-level")).toEqual(claude);

    const pi: AgentModelSelection = { provider: "pi", model: "pi-default" };
    expect(getSelectionEffort(setSelectionEffort(pi, "xhigh"))).toBe("xhigh");

    const codex: AgentModelSelection = { provider: "codex", model: "gpt-6-astra" };
    expect(getSelectionEffort(setSelectionEffort(codex, "ultra"))).toBe("ultra");
  });

  it("resolves active effort index with default fallback and empty ladder handling", () => {
    const claude: AgentModelSelection = { provider: "claudeAgent", model: "claude-sonnet-5" };
    const caps = capabilitiesForSelection(claude);
    // Default for Claude is "high" (index 2).
    expect(resolveActiveEffortIndex(claude, caps.reasoningEffortLevels)).toBe(2);
    expect(
      resolveActiveEffortIndex(
        setSelectionEffort(claude, "ultrathink"),
        caps.reasoningEffortLevels,
      ),
    ).toBe(5);

    const opencode: AgentModelSelection = { provider: "opencode", model: "opencode-default" };
    const openCaps = capabilitiesForSelection(opencode);
    expect(openCaps.reasoningEffortLevels).toEqual([]);
    expect(resolveActiveEffortIndex(opencode, openCaps.reasoningEffortLevels)).toBe(-1);
  });

  it("updates fast mode, thinking toggle, and context window cleanly", () => {
    const claude: AgentModelSelection = {
      provider: "claudeAgent",
      model: "claude-sonnet-5",
      options: { contextWindow: "200k" },
    };
    const caps = capabilitiesForSelection(claude);
    const ctxOpts = contextWindowOptionsFor(caps);
    expect(getSelectionContextWindow(claude, ctxOpts)).toBe("200k");

    const with1m = setSelectionContextWindow(claude, "1m");
    expect(with1m.provider).toBe("claudeAgent");
    if (with1m.provider === "claudeAgent") {
      expect(with1m.options?.autoCompactWindow).toBe("1m");
      expect(with1m.options?.contextWindow).toBeUndefined();
    }

    const withFast = setSelectionFastMode(with1m, true);
    expect(getSelectionFastMode(withFast)).toBe(true);

    const withNoThink = setSelectionThinking(withFast, false);
    expect(getSelectionThinking(withNoThink)).toBe(false);

    const created = createSelectionForModel(
      "codex",
      "gpt-5.4",
      capabilitiesForSelection({
        provider: "codex",
        model: "gpt-5.4",
      }),
    );
    expect(getSelectionEffort(created)).toBe("medium");
  });
});
