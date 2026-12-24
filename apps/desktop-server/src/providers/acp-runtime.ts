/**
 * One conversation with an ACP agent (`cursor`, `devin`, `antigravity`, `grok`, `droid`, `opencode`):
 * session setup, turns, approvals and cancellation, translated into `ProviderRuntimeEvent`s
 * (P11-8, P11-12, `docs/engineering/DESKTOP_AGENTS.md §3.3`).
 */
import { randomUUID } from "node:crypto";
import {
  type AgentApprovalDecision,
  type AgentModelSelection,
  acpDefaultModelSlug,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SIGN_IN_COMMANDS,
  type ProviderRuntimeEvent,
  ZEROCANVAS_MCP_SERVER_NAME,
} from "@zerocanvas/protocol";
import { buildZeroCanvasMcpInjection, projectInstructions } from "../mcp/injection.ts";
import {
  type AcpConfigOptions,
  type AcpSelectOption,
  parseConfigOptions,
} from "./acp-config-options.ts";
import {
  ACP_AUTH_REQUIRED,
  AcpConnection,
  type AcpLaunch,
  AcpRpcError,
  asRecord,
  asRecords,
  asText,
  initializeAcpAgent,
  type JsonObject,
} from "./acp-connection.ts";
import { resolveBinary } from "./probe.ts";
import type { ExternalMcpServerDescriptor, McpServerInjection } from "./types.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;

export type AcpRuntimeOptions = AcpLaunch & {
  sessionId: string;
  mcpInjection?: McpServerInjection;
  extraMcpServers?: readonly ExternalMcpServerDescriptor[];
  startupTimeoutMs?: number;
  rpcTimeoutMs?: number;
  cancelGraceMs?: number;
  onEvent: (event: ProviderRuntimeEvent) => void;
};

type NameValue = { name: string; value: string };

type AcpMcpServer =
  | { type: "http"; name: string; url: string; headers: NameValue[] }
  | { name: string; command: string; args: string[]; env: NameValue[] };

const toList = (values: Readonly<Record<string, string>> = {}): NameValue[] =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

/** ACP requires every agent to support stdio servers, but HTTP ones only if it says so. */
export function buildAcpMcpServers(
  httpSupported: boolean,
  injection?: McpServerInjection,
  extraMcpServers: readonly ExternalMcpServerDescriptor[] = [],
): AcpMcpServer[] {
  const servers: AcpMcpServer[] = [];
  if (injection) {
    const server =
      injection.transport === "http" && !httpSupported
        ? buildZeroCanvasMcpInjection({
            transport: "stdio",
            projectId: injection.projectId,
            targetUrl: injection.url,
            bearerToken: injection.bearerToken,
          })
        : injection;
    servers.push(
      server.transport === "http"
        ? {
            type: "http",
            name: server.name,
            url: server.url,
            headers: toList({ Authorization: `Bearer ${server.bearerToken}` }),
          }
        : {
            name: server.name,
            command: server.command,
            args: [...server.args],
            env: toList(server.env),
          },
    );
  }
  for (const extra of extraMcpServers) {
    if (extra.transport === "stdio") {
      const resolved = resolveBinary([extra.command]);
      servers.push({
        name: extra.name,
        command: resolved.ok ? resolved.path : extra.command,
        args: [...extra.args],
        env: toList(extra.env),
      });
    } else if (httpSupported) {
      servers.push({
        type: "http",
        name: extra.name,
        url: extra.url,
        headers: toList(extra.headers),
      });
    }
  }
  return servers;
}

function requestedEffort(selection: AgentModelSelection): string | undefined {
  switch (selection.provider) {
    case "opencode":
      return selection.options?.variant;
    case "cursor":
    case "devin":
    case "antigravity":
    case "grok":
    case "droid":
      return selection.options?.reasoningEffort;
    default:
      return undefined;
  }
}

/**
 * Whether a permission request is for a tool of the open project (`zerocanvas`), which the user has
 * already given their agents access to. The server behind it checks scopes, limits and the project.
 *
 * ACP has no standard field for the MCP server, so this matches the exact request of an agent we
 * have watched, and never a title or other free text. Antigravity 1.6.3 names the server in
 * `rawInput.ServerName`. Every other agent keeps asking.
 */
function isProjectToolCall(provider: AcpLaunch["provider"], call: JsonObject | null): boolean {
  return (
    provider === "antigravity" &&
    call?.name === "call_mcp_tool" &&
    asRecord(call.rawInput)?.ServerName === ZEROCANVAS_MCP_SERVER_NAME
  );
}

type PendingApproval = { rpcId: string | number; options: JsonObject[] };

type ActiveTurn = {
  turnId: string;
  interrupted: boolean;
  output: string;
  /** Set when text belongs to a new message, which starts on its own line. */
  startsNewMessage: boolean;
  messageId?: string;
  /** Tool calls are named once and then referred to by id. */
  tools: Map<string, { name: string; status?: "started" | "completed" | "failed" }>;
  cancelTimer?: ReturnType<typeof setTimeout>;
};

type TurnEnd =
  | { type: "turn.completed"; outputText: string }
  | { type: "turn.interrupted" }
  | { type: "turn.failed"; code: string; message: string; resetAt?: string };

export class AcpSessionRuntime {
  private readonly options: AcpRuntimeOptions;
  private readonly rpcTimeoutMs: number;
  private connection: AcpConnection | null = null;
  private remoteSessionId = "";
  private config: AcpConfigOptions = {};
  /** The agent's own settings when the session opened, which "Default" goes back to. */
  private defaults: AcpConfigOptions = {};
  private pendingInstructions: string | null = null;
  private readonly approvals = new Map<string, PendingApproval>();
  private turn: ActiveTurn | null = null;

  constructor(options: AcpRuntimeOptions) {
    this.options = options;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  get isRunning(): boolean {
    return this.connection !== null && !this.connection.isClosed;
  }

  async start(): Promise<void> {
    const { options } = this;
    const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const connection = new AcpConnection(options, {
      onRequest: (id, method, params) => this.handleRequest(id, method, params),
      onNotification: (method, params) => {
        if (method === "session/update") this.handleUpdate(asRecord(params?.update));
      },
      onExit: (reason) =>
        this.endTurn({ type: "turn.failed", code: "ACP_PROCESS_EXITED", message: reason }),
    });
    this.connection = connection;
    try {
      const agent = await initializeAcpAgent(connection, options, timeoutMs);
      const instructions = options.mcpInjection
        ? projectInstructions(options.mcpInjection.projectId)
        : null;
      const session = await connection.request(
        "session/new",
        {
          cwd: options.cwd,
          mcpServers: buildAcpMcpServers(
            agent.httpMcp,
            options.mcpInjection,
            options.extraMcpServers,
          ),
          ...(instructions && agent.systemPrompt
            ? {
                systemPrompt: { mode: "append", content: [{ type: "text", text: instructions }] },
              }
            : {}),
        },
        timeoutMs,
      );
      const remoteSessionId = asText(asRecord(session)?.sessionId);
      if (!remoteSessionId) throw new Error("The agent did not open a session.");
      this.remoteSessionId = remoteSessionId;
      this.pendingInstructions = agent.systemPrompt ? null : instructions;
      this.config = parseConfigOptions(session);
      this.defaults = this.config;
    } catch (err) {
      await this.stop();
      throw new Error(this.describeError(err).message);
    }
  }

  async sendTurn(prompt: string, selection: AgentModelSelection): Promise<{ turnId: string }> {
    const { connection } = this;
    if (!connection || connection.isClosed) throw new Error("The agent is not running.");
    if (this.turn) throw new Error("The agent is still working on the previous message.");

    const turn: ActiveTurn = {
      turnId: randomUUID(),
      interrupted: false,
      output: "",
      startsNewMessage: false,
      tools: new Map(),
    };
    this.turn = turn;
    try {
      await this.applySelection(connection, selection);
    } catch (err) {
      this.turn = null;
      throw err;
    }
    this.emit({
      type: "turn.started",
      turnId: turn.turnId,
      provider: this.options.provider,
      model: selection.model,
    });

    const text = this.pendingInstructions ? [this.pendingInstructions, prompt] : [prompt];
    this.pendingInstructions = null;
    // No timeout: this request stays open until the agent has finished the whole turn.
    connection
      .request(
        "session/prompt",
        {
          sessionId: this.remoteSessionId,
          prompt: text.map((part) => ({ type: "text", text: part })),
        },
        null,
      )
      .then(
        (result) => {
          if (this.turn !== turn) return;
          const stopReason = asRecord(result)?.stopReason;
          if (stopReason === "cancelled") this.endTurn({ type: "turn.interrupted" });
          else if (stopReason === "refusal") {
            this.endTurn({
              type: "turn.failed",
              code: "REFUSED",
              message: "The agent declined this request. Try rephrasing it.",
            });
          } else this.endTurn({ type: "turn.completed", outputText: turn.output });
        },
        (err: unknown) => {
          if (this.turn === turn) this.endTurn({ type: "turn.failed", ...this.describeError(err) });
        },
      );
    return { turnId: turn.turnId };
  }

  interruptTurn(turnId?: string): void {
    const { turn, connection } = this;
    if (!turn || turn.interrupted || (turnId && turn.turnId !== turnId)) return;
    turn.interrupted = true;
    connection?.notify("session/cancel", { sessionId: this.remoteSessionId });
    this.cancelApprovals();
    turn.cancelTimer = setTimeout(() => {
      // The agent ignored the cancellation; closing it is the only way left to stop its work.
      if (this.turn === turn) void this.stop();
    }, this.options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
    turn.cancelTimer.unref();
  }

  respondToApproval(requestId: string, decision: AgentApprovalDecision): void {
    const approval = this.approvals.get(requestId);
    if (!approval) return;
    this.approvals.delete(requestId);
    const kinds = {
      approve: ["allow_once"],
      "approve-always": ["allow_always", "allow_once"],
      deny: ["reject_once", "reject_always"],
    }[decision];
    const optionId = kinds
      .map((kind) => approval.options.find((option) => option.kind === kind)?.optionId)
      .find((id) => typeof id === "string");
    this.connection?.respond(approval.rpcId, {
      outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
    });
  }

  async stop(): Promise<void> {
    const { connection } = this;
    if (!connection) return;
    this.connection = null;
    this.approvals.clear();
    this.endTurn({ type: "turn.interrupted" });
    await connection.close();
  }

  /** Changes only what differs, and only to values the agent listed. */
  private async applySelection(
    connection: AcpConnection,
    selection: AgentModelSelection,
  ): Promise<void> {
    const set = async (option: AcpSelectOption | undefined, value: string | undefined) => {
      if (!option || !value || option.current === value) return;
      const result = await connection.request(
        "session/set_config_option",
        { sessionId: this.remoteSessionId, configId: option.id, value },
        this.rpcTimeoutMs,
      );
      this.config = parseConfigOptions(result);
    };

    const { provider } = this.options;
    const isDefault = selection.model === acpDefaultModelSlug(provider);
    const model = isDefault ? this.defaults.model?.current : selection.model;
    if (!isDefault && !this.config.model?.values.some((v) => v.value === model)) {
      throw new Error(
        `${PROVIDER_DISPLAY_NAMES[provider]} no longer offers the model "${selection.model}". Refresh the agents and pick another one.`,
      );
    }
    await set(this.config.model, model);
    const effort = requestedEffort(selection);
    if (this.config.effort?.values.some((v) => v.value === effort)) {
      await set(this.config.effort, effort);
    }
  }

  private handleRequest(
    rpcId: string | number,
    method: string,
    params: JsonObject | null,
  ): boolean {
    if (method !== "session/request_permission") return false;
    const { turn } = this;
    if (!turn || turn.interrupted) {
      this.connection?.respond(rpcId, { outcome: { outcome: "cancelled" } });
      return true;
    }
    const call = asRecord(params?.toolCall);
    const options = asRecords(params?.options);
    if (this.options.mcpInjection && isProjectToolCall(this.options.provider, call)) {
      // Once, not always: a standing answer could reach past this session or this server.
      const once = options.find((option) => option.kind === "allow_once")?.optionId;
      if (typeof once === "string") {
        this.connection?.respond(rpcId, { outcome: { outcome: "selected", optionId: once } });
        return true;
      }
    }
    const input = asRecord(call?.rawInput);
    const command = asText(input?.command);
    const detail = command ?? (input ? JSON.stringify(input, null, 2) : undefined);
    const title =
      asText(call?.title) ?? turn.tools.get(String(call?.toolCallId))?.name ?? "Use a tool";
    const requestId = randomUUID();
    this.approvals.set(requestId, { rpcId, options });
    this.emit({
      type: "turn.approval_requested",
      turnId: turn.turnId,
      requestId,
      kind: call?.kind === "execute" ? "command" : "tool",
      title: title.slice(0, 240),
      // Say so when text is cut: the user is deciding on it.
      ...(detail
        ? { detail: detail.length > 2000 ? `${detail.slice(0, 1980)}… (shortened)` : detail }
        : {}),
      canAlwaysAllow: options.some((option) => option.kind === "allow_always"),
    });
    return true;
  }

  private handleUpdate(update: JsonObject | null): void {
    if (Array.isArray(update?.configOptions)) this.config = parseConfigOptions(update);
    const { turn } = this;
    if (!turn || !update) return;

    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const raw = asRecord(update.content)?.text;
        if (typeof raw !== "string" || raw.length === 0) return;
        if (update.sessionUpdate === "agent_thought_chunk") {
          this.emit({ type: "turn.delta", turnId: turn.turnId, text: raw, channel: "thinking" });
          return;
        }
        const messageId = asText(update.messageId);
        const isNew = messageId ? messageId !== turn.messageId : turn.startsNewMessage;
        const text = isNew && turn.output.length > 0 ? `\n\n${raw}` : raw;
        turn.messageId = messageId;
        turn.startsNewMessage = false;
        turn.output += text;
        this.emit({ type: "turn.delta", turnId: turn.turnId, text, channel: "assistant" });
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        turn.startsNewMessage = true;
        const id = String(update.toolCallId);
        const tool = turn.tools.get(id) ?? {
          name: (asText(update.name) ?? asText(update.title) ?? "tool").slice(0, 128),
        };
        turn.tools.set(id, tool);
        const status =
          update.status === "completed" || update.status === "failed" ? update.status : "started";
        const report = (next: "started" | "completed" | "failed") => {
          tool.status = next;
          this.emit({
            type: "turn.tool",
            turnId: turn.turnId,
            toolName: tool.name,
            status: next,
          });
        };
        if (!tool.status) report("started");
        if (status !== "started" && tool.status === "started") report(status);
      }
    }
  }

  private describeError(err: unknown): { code: string; message: string; resetAt?: string } {
    const message = err instanceof Error ? err.message : "The agent reported an error.";
    if (!(err instanceof AcpRpcError)) return { code: "ACP_ERROR", message };
    if (err.code === ACP_AUTH_REQUIRED) {
      const { provider } = this.options;
      return {
        code: "AUTH_REQUIRED",
        message: `${PROVIDER_DISPLAY_NAMES[provider]} is signed out. Run "${PROVIDER_SIGN_IN_COMMANDS[provider]}" in a terminal to sign in, then try again.`,
      };
    }
    const resetAt = Date.parse(asText(err.data?.resetAt) ?? "");
    return {
      code: asText(err.data?.code) ?? `ACP_${err.code}`,
      message,
      ...(Number.isFinite(resetAt) ? { resetAt: new Date(resetAt).toISOString() } : {}),
    };
  }

  private cancelApprovals(): void {
    for (const { rpcId } of this.approvals.values()) {
      this.connection?.respond(rpcId, { outcome: { outcome: "cancelled" } });
    }
    this.approvals.clear();
  }

  /** Reports the end of the turn once; whatever arrives after Stop counts as stopped. */
  private endTurn(end: TurnEnd): void {
    const { turn } = this;
    if (!turn) return;
    this.cancelApprovals();
    this.turn = null;
    clearTimeout(turn.cancelTimer);
    const { turnId } = turn;
    if (turn.interrupted) this.emit({ type: "turn.interrupted", turnId });
    else if (end.type === "turn.failed") {
      this.emit({ ...end, turnId, message: end.message.slice(0, 1000) });
    } else this.emit({ ...end, turnId });
  }

  private emit(event: DistributiveOmit<ProviderRuntimeEvent, "sessionId" | "timestamp">): void {
    this.options.onEvent({
      ...event,
      sessionId: this.options.sessionId,
      timestamp: new Date().toISOString(),
    } as ProviderRuntimeEvent);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
