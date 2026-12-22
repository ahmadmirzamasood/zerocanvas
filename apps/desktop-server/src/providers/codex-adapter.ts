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
import { formatCodexMcpArgs } from "../mcp/injection.ts";
import { extractTurnTokenUsage } from "../usage/transcript-analytics.ts";
import {
  type ActiveTurnState,
  BaseCliProviderAdapter,
  type CliSessionState,
  type CliTurnSpec,
} from "./cli-adapter-base.ts";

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

    const args: string[] = ["exec", "--json", "--model", selection.model];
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
      args.push(...mcp.args);
      env = {
        ...mcp.env,
        ZEROCANVAS_PROJECT_ID: session.mcpInjection.projectId,
      };
    }

    args.push(prompt);
    return { args, ...(env ? { env } : {}) };
  }

  protected translateNativeEvent(
    sessionId: string,
    turn: ActiveTurnState,
    payload: Record<string, unknown>,
  ): ProviderRuntimeEvent[] {
    const timestamp = new Date().toISOString();
    const type = typeof payload.type === "string" ? payload.type : "";

    if (type === "item.delta" || type === "agent_message.delta" || type === "assistant.delta") {
      const text =
        typeof payload.delta === "string"
          ? payload.delta
          : typeof payload.text === "string"
            ? payload.text
            : null;
      if (text !== null) {
        const channel = payload.channel === "thinking" ? "thinking" : "assistant";
        return [
          {
            type: "turn.delta",
            sessionId,
            turnId: turn.turnId,
            text,
            channel,
            timestamp,
          },
        ];
      }
    }

    if (type === "item.started" || type === "item.completed") {
      const item =
        payload.item && typeof payload.item === "object"
          ? (payload.item as Record<string, unknown>)
          : null;
      const itemType = typeof item?.type === "string" ? item.type : "";
      if (itemType === "tool_call" || itemType === "command_execution") {
        const toolName =
          typeof item?.name === "string" && item.name.trim().length > 0
            ? item.name.trim().slice(0, 128)
            : itemType;
        const status =
          type === "item.started" ? "started" : item?.status === "failed" ? "failed" : "completed";
        const summary =
          typeof item?.summary === "string" && item.summary.trim().length > 0
            ? item.summary.trim().slice(0, 500)
            : undefined;
        return [
          {
            type: "turn.tool",
            sessionId,
            turnId: turn.turnId,
            toolName,
            status,
            ...(summary ? { summary } : {}),
            timestamp,
          },
        ];
      }
    }

    if (type === "approval.requested") {
      const requestId =
        typeof payload.requestId === "string" && payload.requestId.trim().length > 0
          ? payload.requestId.trim().slice(0, 128)
          : `${turn.turnId}-approval`;
      const title =
        typeof payload.title === "string" && payload.title.trim().length > 0
          ? payload.title.trim().slice(0, 240)
          : "Approval required";
      const kind =
        payload.kind === "command" || payload.kind === "question" ? payload.kind : "tool";
      return [
        {
          type: "turn.approval_requested",
          sessionId,
          turnId: turn.turnId,
          requestId,
          kind,
          title,
          ...(typeof payload.detail === "string" && payload.detail.trim().length > 0
            ? { detail: payload.detail.trim().slice(0, 2000) }
            : {}),
          timestamp,
        },
      ];
    }

    if (type === "turn.completed" || type === "response.completed") {
      const outputText =
        typeof payload.outputText === "string"
          ? payload.outputText
          : typeof payload.text === "string"
            ? payload.text
            : turn.outputParts.join("");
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

    if (type === "turn.failed" || type === "error") {
      const message =
        typeof payload.message === "string" && payload.message.trim().length > 0
          ? payload.message.trim().slice(0, 1000)
          : "Codex turn failed.";
      const resetAt =
        typeof payload.resetAt === "string" && payload.resetAt.trim().length > 0
          ? payload.resetAt.trim()
          : undefined;
      return [
        {
          type: "turn.failed",
          sessionId,
          turnId: turn.turnId,
          code: typeof payload.code === "string" && payload.code ? payload.code : "PROVIDER_ERROR",
          message,
          ...(resetAt ? { resetAt } : {}),
          timestamp,
        },
      ];
    }

    return [];
  }
}
