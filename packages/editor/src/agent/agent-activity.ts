import type { ProviderRuntimeEvent } from "@zerocanvas/protocol";

export type AgentStep = {
  id: number;
  toolName: string;
  status: "running" | "completed" | "failed";
};

/** What the agent is doing in the current turn; null between turns. */
export type AgentActivity = {
  startedAtMs: number;
  phase: "waiting" | "thinking" | "working" | "writing";
  steps: readonly AgentStep[];
};

export function nextAgentActivity(
  activity: AgentActivity | null,
  event: ProviderRuntimeEvent,
  nowMs: number,
): AgentActivity | null {
  switch (event.type) {
    case "turn.started":
      return { startedAtMs: nowMs, phase: "waiting", steps: [] };
    case "turn.completed":
    case "turn.failed":
    case "turn.interrupted":
    case "session.stopped":
      return null;
    case "turn.delta": {
      const phase = event.channel === "thinking" ? "thinking" : "writing";
      return activity && activity.phase !== phase ? { ...activity, phase } : activity;
    }
    case "turn.tool": {
      if (!activity) return null;
      const { toolName } = event;
      if (event.status === "started") {
        const step: AgentStep = { id: activity.steps.length, toolName, status: "running" };
        return { ...activity, phase: "working", steps: [...activity.steps, step] };
      }
      // Events carry no call id, so parallel calls to one tool settle oldest first.
      const settled = activity.steps.find((s) => s.status === "running" && s.toolName === toolName);
      const status = event.status;
      const steps = activity.steps.map((s) => (s === settled ? { ...s, status } : s));
      const working = steps.some((s) => s.status === "running");
      return { ...activity, phase: working ? "working" : "thinking", steps };
    }
    default:
      return activity;
  }
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  screenshot: "Take a screenshot",
  ToolSearch: "Load tools",
  Skill: "Load a skill",
  Bash: "Run a command",
  PowerShell: "Run a command",
  command: "Run a command",
};

/** Turns a tool name into words, using the editor's terms ("layer", not "node"). */
export function toolStepLabel(toolName: string): string {
  const name = toolName.split("__").at(-1) || toolName;
  const known = TOOL_LABELS[name];
  if (known) return known;
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^get\b/, "read")
    .replace(/^upsert\b/, "update")
    .replace(/\bnode(s?)\b/g, "layer$1");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
