/**
 * Native Claude Code `ProviderAdapter` (P11-4, `DESKTOP_AGENTS.md §3.2–§3.3`).
 *
 * Translates Claude Code CLI `--output-format stream-json` NDJSON streams into canonical
 * `ProviderRuntimeEvent`s, maps `api-effort` values to `--effort` flags, and prepends
 * `prompt-prefix` effort directives (`ultrathink` / `ultracode`) to the prompt.
 */
import {
  type AgentModelSelection,
  CLAUDE_API_EFFORT_OPTIONS,
  type ProviderAdapterCapabilities,
  type ProviderRuntimeEvent,
} from "@zerocanvas/protocol";
import {
  type ActiveTurnState,
  BaseCliProviderAdapter,
  type CliTurnSpec,
} from "./cli-adapter-base.ts";

const API_EFFORT_SET = new Set<string>(CLAUDE_API_EFFORT_OPTIONS);

export class ClaudeCodeAdapter extends BaseCliProviderAdapter {
  readonly provider = "claudeAgent" as const;
  readonly capabilities: ProviderAdapterCapabilities = {
    supportsModelSwitch: true,
    supportsTurnSteer: false,
    supportsRuntimeModelDiscovery: true,
    supportsSkills: true,
    supportsSlashCommands: true,
    supportsUsagePolling: true,
  };

  protected modelDiscoveryArgs(): string[] {
    return ["models", "--json"];
  }

  protected buildTurnSpec(selection: AgentModelSelection, prompt: string): CliTurnSpec {
    if (selection.provider !== "claudeAgent") {
      throw new Error(`Expected claudeAgent selection, received ${selection.provider}.`);
    }

    let finalPrompt = prompt;
    const args: string[] = [
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      selection.model,
    ];

    const effort = selection.options?.effort;
    if (effort) {
      if (API_EFFORT_SET.has(effort)) {
        args.push("--effort", effort);
      } else {
        // Prompt-injected modes (`ultrathink`, `ultracode`) prefix the user prompt.
        finalPrompt = `${effort}: ${prompt}`;
      }
    }

    args.push("-p", finalPrompt);
    return { args };
  }

  protected translateNativeEvent(
    sessionId: string,
    turn: ActiveTurnState,
    payload: Record<string, unknown>,
  ): ProviderRuntimeEvent[] {
    const timestamp = new Date().toISOString();
    const type = typeof payload.type === "string" ? payload.type : "";

    if (type === "delta" || type === "content_block_delta") {
      const text =
        typeof payload.text === "string"
          ? payload.text
          : payload.delta &&
              typeof payload.delta === "object" &&
              typeof (payload.delta as Record<string, unknown>).text === "string"
            ? ((payload.delta as Record<string, unknown>).text as string)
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

    if (type === "tool_use" || type === "tool_result") {
      const toolName =
        typeof payload.name === "string" && payload.name.trim().length > 0
          ? payload.name.trim().slice(0, 128)
          : "tool";
      const status =
        type === "tool_use" ? "started" : payload.is_error === true ? "failed" : "completed";
      const summary =
        typeof payload.summary === "string" && payload.summary.trim().length > 0
          ? payload.summary.trim().slice(0, 500)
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

    if (type === "approval_request") {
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

    if (type === "result") {
      if (payload.is_error === true) {
        const message =
          typeof payload.error === "string" && payload.error.trim().length > 0
            ? payload.error.trim().slice(0, 1000)
            : typeof payload.result === "string" && payload.result.trim().length > 0
              ? payload.result.trim().slice(0, 1000)
              : "Claude Code turn failed.";
        const resetAt =
          typeof payload.resetAt === "string" && payload.resetAt.trim().length > 0
            ? payload.resetAt.trim()
            : undefined;
        return [
          {
            type: "turn.failed",
            sessionId,
            turnId: turn.turnId,
            code:
              typeof payload.code === "string" && payload.code ? payload.code : "PROVIDER_ERROR",
            message,
            ...(resetAt ? { resetAt } : {}),
            timestamp,
          },
        ];
      }

      const outputText =
        typeof payload.result === "string" ? payload.result : turn.outputParts.join("");
      return [
        {
          type: "turn.completed",
          sessionId,
          turnId: turn.turnId,
          outputText,
          timestamp,
        },
      ];
    }

    return [];
  }
}
