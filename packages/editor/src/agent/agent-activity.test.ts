import type { ProviderRuntimeEvent } from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import {
  type AgentActivity,
  formatElapsed,
  nextAgentActivity,
  toolStepLabel,
} from "./agent-activity.ts";

const base = { sessionId: "s", turnId: "t", timestamp: "2026-12-23T09:00:00.000Z" };
const started: ProviderRuntimeEvent = {
  ...base,
  type: "turn.started",
  provider: "claudeAgent",
  model: "claude-sonnet-5",
};
const tool = (
  toolName: string,
  status: "started" | "completed" | "failed",
): ProviderRuntimeEvent => ({ ...base, type: "turn.tool", toolName, status });
const run = (...events: ProviderRuntimeEvent[]) =>
  events.reduce<AgentActivity | null>((a, e) => nextAgentActivity(a, e, 1_000), null);

describe("agent activity", () => {
  it("follows a turn from waiting, through tools, to writing", () => {
    expect(run(started)).toEqual({ startedAtMs: 1_000, phase: "waiting", steps: [] });
    expect(run(started, tool("get_page_tree", "started"))?.steps).toEqual([
      { id: 0, toolName: "get_page_tree", status: "running" },
    ]);
    const writing = run(
      started,
      tool("get_page_tree", "started"),
      tool("get_page_tree", "completed"),
      { ...base, type: "turn.delta", text: "Done", channel: "assistant" },
    );
    expect(writing?.phase).toBe("writing");
    expect(writing?.steps[0]?.status).toBe("completed");
  });

  it("settles parallel calls to the same tool one at a time", () => {
    const activity = run(
      started,
      tool("update_node", "started"),
      tool("update_node", "started"),
      tool("update_node", "failed"),
    );
    expect(activity?.steps.map((s) => s.status)).toEqual(["failed", "running"]);
    expect(activity?.phase).toBe("working");
  });

  it("clears when the turn ends and ignores events outside a turn", () => {
    expect(run(started, { ...base, type: "turn.interrupted" })).toBeNull();
    expect(run(started, { ...base, type: "turn.completed", outputText: "ok" })).toBeNull();
    expect(run(tool("get_node", "started"))).toBeNull();
  });
});

describe("toolStepLabel", () => {
  it.each([
    ["get_page_tree", "Read page tree"],
    ["read_code_file", "Read code file"],
    ["insert_nodes", "Insert layers"],
    ["update_node", "Update layer"],
    ["upsert_variables", "Update variables"],
    ["screenshot", "Take a screenshot"],
    ["ToolSearch", "Load tools"],
    ["command", "Run a command"],
    ["WebSearch", "Web search"],
    ["mcp__linear__list_issues", "List issues"],
  ])("%s reads as %s", (name, label) => {
    expect(toolStepLabel(name)).toBe(label);
  });
});

it("formats elapsed time", () => {
  expect(formatElapsed(-5)).toBe("0s");
  expect(formatElapsed(59_900)).toBe("59s");
  expect(formatElapsed(125_000)).toBe("2m 05s");
});
