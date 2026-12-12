/**
 * Shared Agent Client Protocol (ACP) session runtime for ACP-compatible local CLIs
 * (`cursor`, `devin`, `antigravity`, `grok`, `droid`, `opencode`)
 * (P11-8, `docs/engineering/DESKTOP_AGENTS.md §3.3`).
 *
 * Handles subprocess spawning, NDJSON JSON-RPC 2.0 framing, bounded request/startup timeouts,
 * turn streaming, cancellation, approval responses, and owned process-tree cleanup.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  AcpProvider,
  AgentModelSelection,
  ProviderRuntimeEvent,
  TurnTokenUsage,
} from "@zerocanvas/protocol";
import { buildSpawnTarget } from "./probe.ts";
import type { ExternalMcpServerDescriptor, McpServerInjection } from "./types.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export type AcpMcpServerEntry =
  | {
      name: string;
      type: "http";
      url: string;
      headers?: Record<string, string>;
    }
  | {
      name: string;
      type: "stdio";
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
    };

export type AcpRuntimeStartOptions = {
  provider: AcpProvider;
  sessionId: string;
  binaryPath: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  selection: AgentModelSelection;
  mcpInjection?: McpServerInjection;
  extraMcpServers?: readonly ExternalMcpServerDescriptor[];
  startupTimeoutMs?: number;
  rpcTimeoutMs?: number;
  onEvent: (event: ProviderRuntimeEvent) => void;
};

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type ActiveAcpTurn = {
  turnId: string;
  interrupted: boolean;
  terminalEmitted: boolean;
  outputParts: string[];
};

/**
 * Terminates a spawned subprocess and its entire owned process tree across platforms.
 * On POSIX, kills the negative process group (`-pid`) when spawned with `detached: true`;
 * on Windows, runs `taskkill /PID <pid> /T /F` alongside direct `child.kill()`.
 */
export function terminateOwnedProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  const pid = child.pid;

  if (process.platform === "win32" && typeof pid === "number") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      killer.unref();
      const guard = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // Ignore if taskkill already exited.
        }
      }, 1_000);
      guard.unref();
    } catch {
      // Fall through to direct child.kill below.
    }
  } else if (process.platform !== "win32" && typeof pid === "number") {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Process group may not exist or already exited.
    }
  }

  try {
    child.kill("SIGTERM");
  } catch {
    // Process may have exited already.
  }

  const killTimer = setTimeout(() => {
    if (child.exitCode !== null) return;
    if (process.platform !== "win32" && typeof pid === "number") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Ignore race.
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore race.
    }
  }, 300);
  killTimer.unref();
}

export function buildAcpMcpServers(
  mcpInjection?: McpServerInjection,
  extraMcpServers?: readonly ExternalMcpServerDescriptor[],
): AcpMcpServerEntry[] {
  const servers: AcpMcpServerEntry[] = [];
  if (mcpInjection) {
    if (mcpInjection.transport === "http") {
      servers.push({
        name: mcpInjection.name,
        type: "http",
        url: mcpInjection.url,
        headers: { Authorization: `Bearer ${mcpInjection.bearerToken}` },
      });
    } else {
      servers.push({
        name: mcpInjection.name,
        type: "stdio",
        command: mcpInjection.command,
        args: [...mcpInjection.args],
        env: { ...mcpInjection.env },
      });
    }
  }
  if (extraMcpServers) {
    for (const extra of extraMcpServers) {
      if (extra.transport === "http") {
        servers.push({
          name: extra.name,
          type: "http",
          url: extra.url,
          ...(extra.headers ? { headers: { ...extra.headers } } : {}),
        });
      } else {
        servers.push({
          name: extra.name,
          type: "stdio",
          command: extra.command,
          args: [...extra.args],
          ...(extra.cwd ? { cwd: extra.cwd } : {}),
          ...(extra.env ? { env: { ...extra.env } } : {}),
        });
      }
    }
  }
  return servers;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractUsage(raw: unknown): TurnTokenUsage | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const inputTokens =
    typeof obj.inputTokens === "number"
      ? obj.inputTokens
      : typeof obj.input_tokens === "number"
        ? obj.input_tokens
        : undefined;
  const outputTokens =
    typeof obj.outputTokens === "number"
      ? obj.outputTokens
      : typeof obj.output_tokens === "number"
        ? obj.output_tokens
        : undefined;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const usage: TurnTokenUsage = {
    inputTokens: Math.max(0, Math.round(inputTokens)),
    outputTokens: Math.max(0, Math.round(outputTokens)),
  };
  if (typeof obj.cacheReadTokens === "number") {
    usage.cacheReadTokens = Math.max(0, Math.round(obj.cacheReadTokens));
  }
  if (typeof obj.cacheWriteTokens === "number") {
    usage.cacheWriteTokens = Math.max(0, Math.round(obj.cacheWriteTokens));
  }
  const rawCost =
    typeof obj.estimatedCostUsd === "number"
      ? obj.estimatedCostUsd
      : typeof obj.costUsd === "number"
        ? obj.costUsd
        : undefined;
  if (rawCost !== undefined && rawCost >= 0) {
    usage.estimatedCostUsd = rawCost;
  }
  return usage;
}

function parseIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export class AcpSessionRuntime {
  readonly sessionId: string;
  readonly provider: AcpProvider;
  private readonly options: AcpRuntimeStartOptions;
  private readonly rpcTimeoutMs: number;
  private child: ChildProcess | null = null;
  private remoteSessionId: string | null = null;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly pendingApprovals = new Map<string, string | number>();
  private activeTurn: ActiveAcpTurn | null = null;
  private stdoutBuffer = "";
  private stopped = false;

  constructor(options: AcpRuntimeStartOptions) {
    this.options = options;
    this.sessionId = options.sessionId;
    this.provider = options.provider;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get currentTurnId(): string | undefined {
    return this.activeTurn?.turnId;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  async start(): Promise<{ remoteSessionId: string }> {
    const env = this.options.env ?? process.env;
    const target = buildSpawnTarget(
      this.options.binaryPath,
      this.options.args,
      process.platform,
      env,
    );
    const child = spawn(target.command, target.args, {
      cwd: this.options.cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString("utf8");
      let nl = this.stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        nl = this.stdoutBuffer.indexOf("\n");
      }
    });

    child.once("error", (err) => {
      this.failAllPending(new Error(`ACP process error: ${err.message}`));
      this.handleUnexpectedExit(`ACP process error: ${err.message}`);
    });

    child.once("exit", (code, signal) => {
      const reason = `ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`;
      this.failAllPending(new Error(reason));
      this.handleUnexpectedExit(reason);
    });

    const startupTimeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    try {
      await this.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "zerocanvas-desktop", version: "1.0.0" },
        },
        startupTimeoutMs,
      );

      const mcpServers = buildAcpMcpServers(
        this.options.mcpInjection,
        this.options.extraMcpServers,
      );
      const sessionRes = asRecord(
        await this.sendRequest(
          "session/new",
          {
            cwd: this.options.cwd,
            model: this.options.selection.model,
            options: this.options.selection.options ?? {},
            mcpServers,
          },
          startupTimeoutMs,
        ),
      );

      const remoteId =
        typeof sessionRes?.sessionId === "string" && sessionRes.sessionId.length > 0
          ? sessionRes.sessionId
          : this.sessionId;
      this.remoteSessionId = remoteId;
      return { remoteSessionId: remoteId };
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async sendTurn(prompt: string, selection?: AgentModelSelection): Promise<{ turnId: string }> {
    if (this.stopped || !this.child || !this.remoteSessionId) {
      throw new Error(`ACP session "${this.sessionId}" is not running.`);
    }
    if (this.activeTurn) {
      throw new Error(`ACP session "${this.sessionId}" already has an active turn.`);
    }

    const activeModel = selection?.model ?? this.options.selection.model;
    const providerOptions = selection?.options ?? this.options.selection.options ?? {};

    const turnId = randomUUID();
    const turn: ActiveAcpTurn = {
      turnId,
      interrupted: false,
      terminalEmitted: false,
      outputParts: [],
    };
    this.activeTurn = turn;

    this.options.onEvent({
      type: "turn.started",
      sessionId: this.sessionId,
      turnId,
      provider: this.provider,
      model: activeModel,
      timestamp: new Date().toISOString(),
    });

    void this.sendRequest("session/prompt", {
      sessionId: this.remoteSessionId,
      turnId,
      model: activeModel,
      options: providerOptions,
      prompt: [{ type: "text", text: prompt }],
    })
      .then((result) => {
        if (turn.terminalEmitted) return;
        turn.terminalEmitted = true;
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        const obj = asRecord(result);
        if (turn.interrupted || obj?.stopReason === "cancelled") {
          this.options.onEvent({
            type: "turn.interrupted",
            sessionId: this.sessionId,
            turnId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
        const outputText =
          typeof obj?.outputText === "string"
            ? obj.outputText
            : typeof obj?.text === "string"
              ? obj.text
              : turn.outputParts.join("");
        const usage = extractUsage(obj?.usage);
        this.options.onEvent({
          type: "turn.completed",
          sessionId: this.sessionId,
          turnId,
          outputText,
          ...(usage ? { usage } : {}),
          timestamp: new Date().toISOString(),
        });
      })
      .catch((err: unknown) => {
        if (turn.terminalEmitted) return;
        turn.terminalEmitted = true;
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        if (turn.interrupted) {
          this.options.onEvent({
            type: "turn.interrupted",
            sessionId: this.sessionId,
            turnId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
        const rpcErr = err as Error & { code?: string; resetAt?: string };
        this.options.onEvent({
          type: "turn.failed",
          sessionId: this.sessionId,
          turnId,
          code: rpcErr.code ?? "ACP_ERROR",
          message: (rpcErr.message || "ACP prompt failed.").slice(0, 1000),
          ...(rpcErr.resetAt ? { resetAt: rpcErr.resetAt } : {}),
          timestamp: new Date().toISOString(),
        });
      });

    return { turnId };
  }

  async interruptTurn(turnId?: string): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    if (turnId && turn.turnId !== turnId) return;
    turn.interrupted = true;
    if (this.remoteSessionId) {
      this.sendNotification("session/cancel", {
        sessionId: this.remoteSessionId,
        turnId: turn.turnId,
      });
    }
  }

  async respondToApproval(
    requestId: string,
    decision: "approve" | "deny",
    answer?: string,
  ): Promise<void> {
    const rpcId = this.pendingApprovals.get(requestId);
    if (rpcId === undefined) return;
    this.pendingApprovals.delete(requestId);
    this.writeJson({
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        outcome: decision === "approve" ? "approved" : "denied",
        ...(answer !== undefined ? { answer } : {}),
      },
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const child = this.child;
    this.child = null;
    this.remoteSessionId = null;
    this.pendingApprovals.clear();
    this.failAllPending(new Error("ACP session stopped."));

    if (this.activeTurn && !this.activeTurn.terminalEmitted) {
      const turn = this.activeTurn;
      turn.interrupted = true;
      turn.terminalEmitted = true;
      this.activeTurn = null;
      this.options.onEvent({
        type: "turn.interrupted",
        sessionId: this.sessionId,
        turnId: turn.turnId,
        timestamp: new Date().toISOString(),
      });
    }

    if (child) {
      terminateOwnedProcessTree(child);
      child.stdin?.end();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    // Response to one of our outgoing JSON-RPC requests.
    if (typeof msg.id === "number" && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        const errObj = asRecord(msg.error);
        const dataObj = asRecord(errObj?.data);
        const error = new Error(
          typeof errObj?.message === "string" ? errObj.message : "ACP RPC error.",
        ) as Error & { code?: string; resetAt?: string };
        error.code =
          typeof dataObj?.code === "string"
            ? dataObj.code
            : typeof errObj?.code === "number"
              ? `ACP_${errObj.code}`
              : "ACP_ERROR";
        const resetAt = parseIsoDate(dataObj?.resetAt ?? errObj?.resetAt);
        if (resetAt) error.resetAt = resetAt;
        pending.reject(error);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming JSON-RPC request from the ACP agent (e.g., permission/approval request).
    if (
      typeof msg.method === "string" &&
      (typeof msg.id === "number" || typeof msg.id === "string")
    ) {
      this.handleAgentRequest(msg.id, msg.method, asRecord(msg.params));
      return;
    }

    // Incoming JSON-RPC notification (e.g., `session/update`).
    if (typeof msg.method === "string") {
      this.handleNotification(msg.method, asRecord(msg.params));
    }
  }

  private handleAgentRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown> | null,
  ): void {
    if (method === "session/request_permission" && this.activeTurn) {
      const requestId = randomUUID();
      this.pendingApprovals.set(requestId, rpcId);
      const kindRaw = params?.kind;
      const kind =
        kindRaw === "command" || kindRaw === "question" || kindRaw === "tool" ? kindRaw : "tool";
      const title =
        typeof params?.title === "string" && params.title.trim().length > 0
          ? params.title.trim().slice(0, 240)
          : "Permission requested";
      const detail =
        typeof params?.detail === "string" && params.detail.trim().length > 0
          ? params.detail.trim().slice(0, 2000)
          : undefined;
      this.options.onEvent({
        type: "turn.approval_requested",
        sessionId: this.sessionId,
        turnId: this.activeTurn.turnId,
        requestId,
        kind,
        title,
        ...(detail ? { detail } : {}),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    this.writeJson({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported ACP client method: ${method}` },
    });
  }

  private handleNotification(method: string, params: Record<string, unknown> | null): void {
    if (method !== "session/update" || !params || !this.activeTurn) return;
    const turn = this.activeTurn;
    const update = asRecord(params.update) ?? params;
    const updateType =
      typeof update.sessionUpdate === "string" ? update.sessionUpdate : update.type;
    const now = new Date().toISOString();

    if (updateType === "agent_message_chunk" || updateType === "assistant_delta") {
      const content = asRecord(update.content);
      const text =
        typeof content?.text === "string"
          ? content.text
          : typeof update.text === "string"
            ? update.text
            : "";
      if (text.length > 0) {
        turn.outputParts.push(text);
        this.options.onEvent({
          type: "turn.delta",
          sessionId: this.sessionId,
          turnId: turn.turnId,
          text,
          channel: "assistant",
          timestamp: now,
        });
      }
      return;
    }

    if (updateType === "agent_thought_chunk" || updateType === "thinking_delta") {
      const content = asRecord(update.content);
      const text =
        typeof content?.text === "string"
          ? content.text
          : typeof update.text === "string"
            ? update.text
            : "";
      if (text.length > 0) {
        this.options.onEvent({
          type: "turn.delta",
          sessionId: this.sessionId,
          turnId: turn.turnId,
          text,
          channel: "thinking",
          timestamp: now,
        });
      }
      return;
    }

    if (updateType === "tool_call" || updateType === "tool_call_update") {
      const toolName =
        typeof update.title === "string" && update.title.trim().length > 0
          ? update.title.trim().slice(0, 128)
          : typeof update.toolName === "string" && update.toolName.trim().length > 0
            ? update.toolName.trim().slice(0, 128)
            : "tool";
      const statusRaw = update.status;
      const status = statusRaw === "completed" || statusRaw === "failed" ? statusRaw : "started";
      const summary =
        typeof update.summary === "string" && update.summary.trim().length > 0
          ? update.summary.trim().slice(0, 500)
          : undefined;
      this.options.onEvent({
        type: "turn.tool",
        sessionId: this.sessionId,
        turnId: turn.turnId,
        toolName,
        status,
        ...(summary ? { summary } : {}),
        timestamp: now,
      });
    }
  }

  private handleUnexpectedExit(reason: string): void {
    if (this.stopped) return;
    if (this.activeTurn && !this.activeTurn.terminalEmitted) {
      const turn = this.activeTurn;
      turn.terminalEmitted = true;
      this.activeTurn = null;
      this.options.onEvent({
        type: turn.interrupted ? "turn.interrupted" : "turn.failed",
        sessionId: this.sessionId,
        turnId: turn.turnId,
        ...(turn.interrupted ? {} : { code: "ACP_PROCESS_EXITED", message: reason.slice(0, 1000) }),
        timestamp: new Date().toISOString(),
      } as ProviderRuntimeEvent);
    }
  }

  private sendRequest(
    method: string,
    params: unknown,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<unknown> {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`ACP process stdin is not writable for "${method}".`));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request "${method}" timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.writeJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  private sendNotification(method: string, params: unknown): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) return;
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private failAllPending(err: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}
