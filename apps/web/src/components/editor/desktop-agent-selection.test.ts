import {
  type AgentModelSelection,
  DEFAULT_MODEL_CATALOG,
  type ProviderDetectionStatus,
} from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import { selectReadyAgent } from "./desktop-agent-selection";

const claude: AgentModelSelection = {
  provider: "claudeAgent",
  model: "claude-sonnet-5",
  options: { effort: "high" },
};
const status = (
  provider: ProviderDetectionStatus["provider"],
  authenticated: boolean,
): ProviderDetectionStatus => ({ provider, installed: true, authenticated });

describe("selectReadyAgent", () => {
  it("keeps the chosen agent and its options while it is ready", () => {
    const providers = [status("codex", true), status("claudeAgent", true)];
    expect(selectReadyAgent(claude, providers, DEFAULT_MODEL_CATALOG)).toBe(claude);
  });

  it("moves to a signed-in agent when the chosen one is signed out", () => {
    const providers = [status("claudeAgent", false), status("codex", true)];
    expect(selectReadyAgent(claude, providers, DEFAULT_MODEL_CATALOG)).toEqual({
      provider: "codex",
      model: DEFAULT_MODEL_CATALOG.codex[0]?.slug,
    });
  });

  it("changes nothing when no agent is ready", () => {
    expect(selectReadyAgent(claude, [status("codex", false)], DEFAULT_MODEL_CATALOG)).toBe(claude);
  });
});
