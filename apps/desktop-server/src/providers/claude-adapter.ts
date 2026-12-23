/**
 * Native Claude Code `ProviderAdapter` (P11-4, `DESKTOP_AGENTS.md §3.2–§3.3`).
 *
 * Translates Claude Code CLI `--output-format stream-json` NDJSON streams into canonical
 * `ProviderRuntimeEvent`s, maps `api-effort` values to `--effort` flags, and prepends
 * `prompt-prefix` effort directives (`ultrathink` / `ultracode`) to the prompt.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentModelSelection,
  CLAUDE_API_EFFORT_OPTIONS,
  type ProviderAdapterCapabilities,
  type ProviderRuntimeEvent,
  ZEROCANVAS_MCP_SERVER_NAME,
} from "@zerocanvas/protocol";
import { formatClaudeMcpConfig, projectInstructions } from "../mcp/injection.ts";
import { extractTurnTokenUsage } from "../usage/transcript-analytics.ts";
import {
  type ActiveTurnState,
  BaseCliProviderAdapter,
  type CliSessionState,
  type CliTurnSpec,
} from "./cli-adapter-base.ts";

const API_EFFORT_SET = new Set<string>(CLAUDE_API_EFFORT_OPTIONS);

const PROJECT_TOOL_PREFIX = `mcp__${ZEROCANVAS_MCP_SERVER_NAME}__`;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function displayToolName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  return name.replace(PROJECT_TOOL_PREFIX, "").slice(0, 128) || "tool";
}

export class ClaudeCodeAdapter extends BaseCliProviderAdapter {
  readonly provider = "claudeAgent" as const;
  private readonly mcpConfigPaths = new Map<string, string>();
  readonly capabilities: ProviderAdapterCapabilities = {
    supportsModelSwitch: true,
    supportsTurnSteer: false,
    supportsRuntimeModelDiscovery: true,
    supportsSkills: true,
    supportsSlashCommands: true,
    supportsUsagePolling: true,
  };

  protected override onSessionStarted(session: CliSessionState): (() => void) | undefined {
    if (!session.mcpInjection) return undefined;
    const dir = join(tmpdir(), "zerocanvas-mcp-configs");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `claude-${session.summary.sessionId}.json`);
    this.mcpConfigPaths.set(session.summary.sessionId, filePath);
    this.onMcpInjectionUpdated(session);
    return () => {
      this.mcpConfigPaths.delete(session.summary.sessionId);
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore if already removed.
      }
    };
  }

  protected override onMcpInjectionUpdated(session: CliSessionState): void {
    const filePath = this.mcpConfigPaths.get(session.summary.sessionId);
    if (!filePath || !session.mcpInjection) return;
    const config = formatClaudeMcpConfig(session.mcpInjection, session.extraMcpServers);
    writeFileSync(filePath, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  protected nativeSessionIdOf(payload: Record<string, unknown>): string | undefined {
    return typeof payload.session_id === "string" ? payload.session_id : undefined;
  }

  protected modelDiscoveryArgs(): string[] {
    return ["models", "--json"];
  }

  protected buildTurnSpec(
    selection: AgentModelSelection,
    prompt: string,
    session?: CliSessionState,
  ): CliTurnSpec {
    if (selection.provider !== "claudeAgent") {
      throw new Error(`Expected claudeAgent selection, received ${selection.provider}.`);
    }

    let finalPrompt = prompt;
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model",
      selection.model,
    ];

    const mcpConfigPath = session ? this.mcpConfigPaths.get(session.summary.sessionId) : undefined;
    if (mcpConfigPath) {
      // Nobody can answer a permission prompt in print mode, so the project's own tools are allowed
      // up front. They are project-scoped and cannot publish, bill or delete projects; every other
      // tool keeps the user's Claude Code permissions.
      args.push(
        "--mcp-config",
        mcpConfigPath,
        "--strict-mcp-config",
        "--allowedTools",
        `mcp__${ZEROCANVAS_MCP_SERVER_NAME}`,
      );
    }
    if (session?.mcpInjection) {
      args.push("--append-system-prompt", projectInstructions(session.mcpInjection.projectId));
    }
    if (session?.nativeSessionId) {
      args.push("--resume", session.nativeSessionId);
    }

    const effort = selection.options?.effort;
    if (effort) {
      if (API_EFFORT_SET.has(effort)) {
        args.push("--effort", effort);
      } else {
        // Prompt-injected modes (`ultrathink`, `ultracode`) prefix the user prompt.
        finalPrompt = `${effort}: ${prompt}`;
      }
    }

    const env = session?.mcpInjection
      ? { ZEROCANVAS_PROJECT_ID: session.mcpInjection.projectId }
      : undefined;
    return { args, stdinText: finalPrompt, ...(env ? { env } : {}) };
  }

  /**
   * Reports a thinking, text or tool block when Claude starts it. Writing a large tool call can take
   * half a minute, so waiting for the full message would leave the user watching nothing.
   */
  private translateBlockStart(
    sessionId: string,
    turn: ActiveTurnState,
    block: Record<string, unknown> | null,
    timestamp: string,
  ): ProviderRuntimeEvent[] {
    const base = { sessionId, turnId: turn.turnId, timestamp };
    if (block?.type === "tool_use" && typeof block.id === "string") {
      if (turn.toolNames.has(block.id)) return [];
      const toolName = displayToolName(block.name);
      turn.toolNames.set(block.id, toolName);
      return [{ ...base, type: "turn.tool", toolName, status: "started" }];
    }
    if (block?.type === "thinking") {
      return [{ ...base, type: "turn.delta", text: "", channel: "thinking" }];
    }
    if (block?.type === "text" && turn.outputParts.length > 0) {
      return [{ ...base, type: "turn.delta", text: "\n\n", channel: "assistant" }];
    }
    return [];
  }

  protected translateNativeEvent(
    sessionId: string,
    turn: ActiveTurnState,
    payload: Record<string, unknown>,
  ): ProviderRuntimeEvent[] {
    const timestamp = new Date().toISOString();
    const type = typeof payload.type === "string" ? payload.type : "";

    // Subagent output is internal to the turn; only the main conversation is shown.
    if (typeof payload.parent_tool_use_id === "string") return [];

    if (type === "stream_event") {
      const event = asRecord(payload.event);
      if (event?.type === "content_block_start") {
        return this.translateBlockStart(sessionId, turn, asRecord(event.content_block), timestamp);
      }
      const delta = event?.type === "content_block_delta" ? asRecord(event.delta) : null;
      const thinking = delta?.type === "thinking_delta";
      const text = thinking ? delta.thinking : delta?.type === "text_delta" ? delta.text : null;
      if (typeof text !== "string" || text.length === 0) return [];
      return [
        {
          type: "turn.delta",
          sessionId,
          turnId: turn.turnId,
          text,
          channel: thinking ? "thinking" : "assistant",
          timestamp,
        },
      ];
    }

    // Text in `assistant` messages already arrived as stream events, as did most tool calls.
    if (type === "assistant" || type === "user") {
      const content = asRecord(payload.message)?.content;
      if (!Array.isArray(content)) return [];
      const events: ProviderRuntimeEvent[] = [];
      for (const item of content) {
        const block = asRecord(item);
        if (block?.type === "tool_use") {
          events.push(...this.translateBlockStart(sessionId, turn, block, timestamp));
        } else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
          events.push({
            type: "turn.tool",
            sessionId,
            turnId: turn.turnId,
            toolName: turn.toolNames.get(block.tool_use_id) ?? "tool",
            status: block.is_error === true ? "failed" : "completed",
            timestamp,
          });
        }
      }
      return events;
    }

    if (type === "rate_limit_event") {
      const info = asRecord(payload.rate_limit_info);
      if (info?.status === "rejected" && typeof info.resetsAt === "number") {
        turn.resetAt = new Date(info.resetsAt * 1000).toISOString();
      }
      return [];
    }

    if (type === "result") {
      if (payload.is_error === true) {
        const errors = Array.isArray(payload.errors) ? payload.errors : [];
        const message = [payload.result, ...errors].find(
          (m): m is string => typeof m === "string" && m.trim().length > 0,
        );
        return [
          {
            type: "turn.failed",
            sessionId,
            turnId: turn.turnId,
            code: turn.resetAt ? "RATE_LIMITED" : "PROVIDER_ERROR",
            message: message?.trim().slice(0, 1000) ?? "Claude Code turn failed.",
            ...(turn.resetAt ? { resetAt: turn.resetAt } : {}),
            timestamp,
          },
        ];
      }

      const outputText =
        typeof payload.result === "string" ? payload.result : turn.outputParts.join("");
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

    return [];
  }
}
