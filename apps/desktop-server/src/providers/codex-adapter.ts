/**
 * Native Codex `ProviderAdapter` (P11-4, `DESKTOP_AGENTS.md §3.2–§3.3`).
 *
 * Translates Codex CLI `exec --json` JSONL streams into canonical `ProviderRuntimeEvent`s and
 * passes `reasoningEffort` via `-c model_reasoning_effort=<effort>`.
 */
import type {
  AgentModelSelection,
  ProviderAdapterCapabilities,
  ProviderRuntimeEvent,
} from "@zerocanvas/protocol";
import { formatCodexMcpArgs, projectInstructions } from "../mcp/injection.ts";
import { extractTurnTokenUsage } from "../usage/transcript-analytics.ts";
import {
  type ActiveTurnState,
  BaseCliProviderAdapter,
  type CliSessionState,
  type CliTurnSpec,
} from "./cli-adapter-base.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class CodexAdapter extends BaseCliProviderAdapter {
  readonly provider = "codex" as const;
  readonly capabilities: ProviderAdapterCapabilities = {
    supportsModelSwitch: true,
    supportsTurnSteer: true,
    supportsRuntimeModelDiscovery: true,
    supportsSkills: true,
    supportsSlashCommands: false,
    supportsUsagePolling: true,
  };

  protected nativeSessionIdOf(payload: Record<string, unknown>): string | undefined {
    return typeof payload.thread_id === "string" ? payload.thread_id : undefined;
  }

  protected modelDiscoveryArgs(): string[] {
    return ["models", "--json"];
  }

  protected buildTurnSpec(
    selection: AgentModelSelection,
    prompt: string,
    session?: CliSessionState,
  ): CliTurnSpec {
    if (selection.provider !== "codex") {
      throw new Error(`Expected codex selection, received ${selection.provider}.`);
    }

    const args: string[] = ["exec", "--json", "--skip-git-repo-check", "--model", selection.model];
    const effort = selection.options?.reasoningEffort;
    if (effort) {
      args.push("-c", `model_reasoning_effort=${effort}`);
    }
    if (selection.options?.fastMode) {
      args.push("-c", "fast_mode=true");
    }

    let env: Record<string, string> | undefined;
    if (session?.mcpInjection) {
      const mcp = formatCodexMcpArgs(session.mcpInjection);
      const instructions = projectInstructions(session.mcpInjection.projectId);
      args.push(...mcp.args, "-c", `developer_instructions=${JSON.stringify(instructions)}`);
      env = {
        ...mcp.env,
        ZEROCANVAS_PROJECT_ID: session.mcpInjection.projectId,
      };
    }

    if (session?.nativeSessionId) {
      args.push("resume", session.nativeSessionId);
    }
    args.push("-");
    return { args, stdinText: prompt, ...(env ? { env } : {}) };
  }

  protected translateNativeEvent(
    sessionId: string,
    turn: ActiveTurnState,
    payload: Record<string, unknown>,
  ): ProviderRuntimeEvent[] {
    const timestamp = new Date().toISOString();
    const type = typeof payload.type === "string" ? payload.type : "";

    if (type === "item.started" || type === "item.completed") {
      const item = asRecord(payload.item);
      const itemType = item?.type;
      if (itemType === "agent_message" || itemType === "reasoning") {
        if (type !== "item.completed" || typeof item?.text !== "string") return [];
        const thinking = itemType === "reasoning";
        // Each message is a complete paragraph, not a token delta.
        const separator = !thinking && turn.outputParts.length > 0 ? "\n\n" : "";
        return [
          {
            type: "turn.delta",
            sessionId,
            turnId: turn.turnId,
            text: `${separator}${item.text}`,
            channel: thinking ? "thinking" : "assistant",
            timestamp,
          },
        ];
      }
      if (itemType === "mcp_tool_call" || itemType === "command_execution") {
        const name = itemType === "mcp_tool_call" ? item?.tool : "command";
        return [
          {
            type: "turn.tool",
            sessionId,
            turnId: turn.turnId,
            toolName: (typeof name === "string" && name.trim().slice(0, 128)) || "tool",
            status:
              type === "item.started"
                ? "started"
                : item?.status === "failed"
                  ? "failed"
                  : "completed",
            timestamp,
          },
        ];
      }
      return [];
    }

    if (type === "turn.completed") {
      const outputText = turn.outputParts.join("");
      const usage = extractTurnTokenUsage(payload);
      return [
        {
          type: "turn.completed",
          sessionId,
          turnId: turn.turnId,
          outputText,
          ...(usage ? { usage } : {}),
          timestamp,
        },
      ];
    }

    // `error` also reports retries that later succeed, so only `turn.failed` or a non-zero exit
    // ends the turn.
    if (type === "error") {
      if (typeof payload.message === "string") turn.lastError = payload.message.slice(0, 1000);
      return [];
    }

    if (type === "turn.failed") {
      const detail = asRecord(payload.error)?.message;
      const message = typeof detail === "string" && detail.trim() ? detail.trim() : turn.lastError;
      const resetAt = typeof payload.resetAt === "string" ? payload.resetAt : undefined;
      return [
        {
          type: "turn.failed",
          sessionId,
          turnId: turn.turnId,
          code: resetAt ? "RATE_LIMITED" : "PROVIDER_ERROR",
          message: message?.slice(0, 1000) || "Codex turn failed.",
          ...(resetAt ? { resetAt } : {}),
          timestamp,
        },
      ];
    }

    return [];
  }
}
