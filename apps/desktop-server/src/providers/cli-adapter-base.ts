/**
 * Shared subprocess, line-framing, and session-lifecycle helpers for CLI-backed ProviderAdapters.
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type AgentModelSelection,
  type AgentProvider,
  type ModelCatalogEntry,
  modelCatalogEntrySchema,
  type ProviderAdapterCapabilities,
  type ProviderDetectionStatus,
  type ProviderRuntimeEvent,
  type ProviderSessionSummary,
} from "@zerocanvas/protocol";
import { BoundedEventQueue } from "./ingress-queue.ts";
import {
  execCommand,
  PROVIDER_BINARY_NAMES,
  probeProvider,
  resolveBinary,
  spawnCliProcess,
} from "./probe.ts";
import { terminateProcessTree } from "./process-tree.ts";
import type {
  ExternalMcpServerDescriptor,
  McpServerInjection,
  ProviderAdapter,
  ProviderConfigOverride,
  ProviderEventListener,
  SendTurnInput,
  StartSessionInput,
} from "./types.ts";

export type CliTurnSpec = {
  args: string[];
  /** The prompt. Never an argument: `cmd.exe` shims reinterpret quotes, `&` and newlines. */
  stdinText: string;
  env?: Record<string, string>;
};

export type ActiveTurnState = {
  turnId: string;
  child: ChildProcess;
  interrupted: boolean;
  failed?: boolean;
  terminalEmitted: boolean;
  outputParts: string[];
  /** Conversation id reported by the CLI during this turn. */
  nativeSessionId?: string;
  /** Tool names by call id, so results can be labelled. */
  toolNames: Map<string, string>;
  /** Last non-terminal error, used when the CLI exits without a failure event. */
  lastError?: string;
  /** When the provider refused the turn for quota, the time the quota resets. */
  resetAt?: string;
};

export type CliSessionState = {
  summary: ProviderSessionSummary;
  selection: AgentModelSelection;
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  mcpInjection?: McpServerInjection;
  extraMcpServers?: readonly ExternalMcpServerDescriptor[];
  /** The CLI's own conversation id; later turns resume it so the agent keeps its context. */
  nativeSessionId?: string;
  cleanup?: () => void;
  activeTurn: ActiveTurnState | null;
};

export function parseDiscoveredModelsJson(stdout: string): ModelCatalogEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as Record<string, unknown>).models)
      ? ((parsed as Record<string, unknown>).models as unknown[])
      : [];

  const valid: ModelCatalogEntry[] = [];
  for (const item of list) {
    const check = modelCatalogEntrySchema.safeParse(item);
    if (check.success) valid.push(check.data);
  }
  return valid;
}

export type CliAdapterOptions = {
  defaultConfig?: ProviderConfigOverride;
  maxQueueSize?: number;
};

export abstract class BaseCliProviderAdapter implements ProviderAdapter {
  abstract readonly provider: AgentProvider;
  abstract readonly capabilities: ProviderAdapterCapabilities;

  protected readonly defaultConfig?: ProviderConfigOverride;
  private readonly sessions = new Map<string, CliSessionState>();
  private readonly listeners = new Set<ProviderEventListener>();
  private readonly eventQueue: BoundedEventQueue;

  constructor(options: CliAdapterOptions = {}) {
    this.defaultConfig = options.defaultConfig;
    this.eventQueue = new BoundedEventQueue({
      maxSize: options.maxQueueSize ?? 256,
      onEvent: async (event) => {
        for (const listener of [...this.listeners]) {
          try {
            await listener(event);
          } catch {
            // Isolate listener errors so other subscribers still receive events.
          }
        }
      },
    });
  }

  protected mergeConfig(config?: ProviderConfigOverride): ProviderConfigOverride {
    return {
      binaryPath: config?.binaryPath ?? this.defaultConfig?.binaryPath,
      env: config?.env ?? this.defaultConfig?.env,
      probeTimeoutMs: config?.probeTimeoutMs ?? this.defaultConfig?.probeTimeoutMs,
    };
  }

  async probe(config?: ProviderConfigOverride): Promise<ProviderDetectionStatus> {
    const merged = this.mergeConfig(config);
    return probeProvider(this.provider, {
      customBinaryPath: merged.binaryPath,
      env: merged.env,
      timeoutMs: merged.probeTimeoutMs,
    });
  }

  async discoverModels(config?: ProviderConfigOverride): Promise<readonly ModelCatalogEntry[]> {
    const merged = this.mergeConfig(config);
    const resolved = resolveBinary(PROVIDER_BINARY_NAMES[this.provider], {
      customBinaryPath: merged.binaryPath,
      env: merged.env,
    });
    if (!resolved.ok) return [];
    const result = await execCommand(resolved.path, this.modelDiscoveryArgs(), {
      env: merged.env,
      timeoutMs: merged.probeTimeoutMs,
    });
    if (result.timedOut || result.spawnError || result.exitCode !== 0) {
      return [];
    }
    return parseDiscoveredModelsJson(result.stdout);
  }

  async startSession(input: StartSessionInput): Promise<ProviderSessionSummary> {
    if (input.selection.provider !== this.provider) {
      throw new Error(
        `Selection provider "${input.selection.provider}" does not match adapter "${this.provider}".`,
      );
    }

    const merged = this.mergeConfig({ binaryPath: input.binaryPath, env: input.env });
    const resolved = resolveBinary(PROVIDER_BINARY_NAMES[this.provider], {
      customBinaryPath: merged.binaryPath,
      env: merged.env,
    });
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }

    const now = new Date().toISOString();
    const sessionId = randomUUID();
    const projectId = input.projectId ?? input.mcpInjection?.projectId;
    const summary: ProviderSessionSummary = {
      sessionId,
      provider: this.provider,
      cwd: input.cwd,
      model: input.selection.model,
      status: "idle",
      ...(projectId ? { projectId } : {}),
      ...(input.mcpInjection
        ? { mcpInjected: true, mcpTransport: input.mcpInjection.transport }
        : {}),
      createdAt: now,
      updatedAt: now,
    };

    const sessionState: CliSessionState = {
      summary,
      selection: input.selection,
      binaryPath: resolved.path,
      env: merged.env,
      mcpInjection: input.mcpInjection,
      extraMcpServers: input.extraMcpServers,
      activeTurn: null,
    };
    const cleanup = this.onSessionStarted(sessionState);
    if (cleanup) {
      sessionState.cleanup = cleanup;
    }

    this.sessions.set(sessionId, sessionState);

    this.emit({
      type: "session.started",
      sessionId,
      provider: this.provider,
      model: input.selection.model,
      timestamp: now,
    });

    return { ...summary };
  }

  updateMcpInjection(sessionId: string, injection: McpServerInjection): void {
    const state = this.sessions.get(sessionId);
    if (!state || state.summary.status === "stopped") return;
    state.mcpInjection = injection;
    this.onMcpInjectionUpdated(state);
  }

  listSessions(): readonly ProviderSessionSummary[] {
    return [...this.sessions.values()].map((s) => ({ ...s.summary }));
  }

  inspectSession(sessionId: string): ProviderSessionSummary | null {
    const state = this.sessions.get(sessionId);
    return state ? { ...state.summary } : null;
  }

  async sendTurn(input: SendTurnInput): Promise<{ turnId: string }> {
    const state = this.sessions.get(input.sessionId);
    if (!state) {
      throw new Error(`Session "${input.sessionId}" was not found.`);
    }
    if (state.summary.status === "stopped") {
      throw new Error(`Session "${input.sessionId}" is already stopped.`);
    }
    if (state.activeTurn) {
      throw new Error(`Session "${input.sessionId}" already has an active turn.`);
    }

    if (input.selection) {
      if (input.selection.provider !== this.provider) {
        throw new Error(
          `Selection provider "${input.selection.provider}" does not match adapter "${this.provider}".`,
        );
      }
      state.selection = input.selection;
      state.summary.model = input.selection.model;
    }

    const turnId = randomUUID();
    const spec = this.buildTurnSpec(state.selection, input.prompt, state);
    const childEnv = spec.env ? { ...(state.env ?? process.env), ...spec.env } : state.env;
    const child = spawnCliProcess(state.binaryPath, spec.args, {
      cwd: state.summary.cwd,
      env: childEnv,
      stdio: "pipe",
    });

    const now = new Date().toISOString();
    const turn: ActiveTurnState = {
      turnId,
      child,
      interrupted: false,
      terminalEmitted: false,
      outputParts: [],
      toolNames: new Map(),
    };
    state.activeTurn = turn;
    state.summary.status = "running";
    state.summary.activeTurnId = turnId;
    state.summary.updatedAt = now;

    this.emit({
      type: "turn.started",
      sessionId: state.summary.sessionId,
      turnId,
      provider: this.provider,
      model: state.summary.model,
      timestamp: now,
    });

    // The CLI may exit before reading its prompt; the exit handler reports that, not EPIPE.
    child.stdin?.on("error", () => {});
    child.stdin?.end(spec.stdinText, "utf8");

    let stdoutBuffer = "";
    const stderrChunks: string[] = [];

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let nl = stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl).trim();
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        if (line.length > 0) {
          this.handleParsedLine(state, turn, line);
        }
        nl = stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk.toString("utf8").slice(0, 1024));
      }
    });

    child.once("error", (err) => {
      this.finalizeTurn(state, turn, {
        code: "SPAWN_ERROR",
        message: err.message.slice(0, 500),
      });
    });

    child.once("exit", () => {
      if (turn.interrupted && !turn.terminalEmitted) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        turn.terminalEmitted = true;
        this.clearActiveTurn(state, turn);
        this.emit({
          type: "turn.interrupted",
          sessionId: state.summary.sessionId,
          turnId: turn.turnId,
          timestamp: new Date().toISOString(),
        });
      }
    });

    child.once("close", (code) => {
      const remainder = stdoutBuffer.trim();
      if (remainder.length > 0) {
        this.handleParsedLine(state, turn, remainder);
      }

      if (turn.terminalEmitted) {
        this.clearActiveTurn(state, turn);
        return;
      }

      if (turn.interrupted) {
        turn.terminalEmitted = true;
        this.clearActiveTurn(state, turn);
        this.emit({
          type: "turn.interrupted",
          sessionId: state.summary.sessionId,
          turnId: turn.turnId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (code === 0) {
        turn.terminalEmitted = true;
        this.clearActiveTurn(state, turn);
        this.emit({
          type: "turn.completed",
          sessionId: state.summary.sessionId,
          turnId: turn.turnId,
          outputText: turn.outputParts.join(""),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const stderrSummary = stderrChunks.join("").trim().slice(0, 500);
      this.finalizeTurn(state, turn, {
        code: turn.resetAt ? "RATE_LIMITED" : "CLI_EXIT_ERROR",
        resetAt: turn.resetAt,
        message:
          turn.lastError ||
          stderrSummary ||
          `Provider CLI exited with status ${code ?? "unknown"}.`,
      });
    });

    return { turnId };
  }

  async interruptTurn(sessionId: string, turnId?: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state?.activeTurn) return;
    if (turnId && state.activeTurn.turnId !== turnId) return;
    state.activeTurn.interrupted = true;
    await terminateProcessTree(state.activeTurn.child);
  }

  async stopSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.summary.status === "stopped") return;
    const activeChild = state.activeTurn?.child;
    if (state.activeTurn) {
      state.activeTurn.interrupted = true;
      state.activeTurn = null;
    }
    state.summary.status = "stopped";
    state.summary.activeTurnId = undefined;
    state.summary.updatedAt = new Date().toISOString();
    if (state.cleanup) {
      try {
        state.cleanup();
      } catch {
        // Best-effort cleanup of per-session temporary files.
      }
      state.cleanup = undefined;
    }

    this.emit({
      type: "session.stopped",
      sessionId,
      provider: this.provider,
      timestamp: state.summary.updatedAt,
    });
    if (activeChild) await terminateProcessTree(activeChild);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stopSession(id)));
    await this.eventQueue.flush();
  }

  subscribe(listener: ProviderEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async flushEvents(): Promise<void> {
    await this.eventQueue.flush();
  }

  protected emit(event: ProviderRuntimeEvent): void {
    this.eventQueue.enqueue(event);
  }

  private clearActiveTurn(state: CliSessionState, turn: ActiveTurnState): void {
    if (state.activeTurn?.turnId === turn.turnId) {
      // A first turn that failed (signed out, quota) may leave nothing to resume.
      if (!turn.failed) state.nativeSessionId ??= turn.nativeSessionId;
      state.activeTurn = null;
      state.summary.activeTurnId = undefined;
      if (state.summary.status !== "stopped") {
        state.summary.status = "idle";
      }
      state.summary.updatedAt = new Date().toISOString();
    }
  }

  private finalizeTurn(
    state: CliSessionState,
    turn: ActiveTurnState,
    failure: { code: string; message: string; resetAt?: string },
  ): void {
    if (turn.terminalEmitted) return;
    turn.terminalEmitted = true;
    turn.failed = true;
    this.clearActiveTurn(state, turn);
    this.emit({
      type: "turn.failed",
      sessionId: state.summary.sessionId,
      turnId: turn.turnId,
      code: failure.code,
      message: failure.message,
      ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  private handleParsedLine(state: CliSessionState, turn: ActiveTurnState, line: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      // Plain text line fallback becomes an assistant delta so non-JSON text is never silently lost.
      turn.outputParts.push(line);
      this.emit({
        type: "turn.delta",
        sessionId: state.summary.sessionId,
        turnId: turn.turnId,
        text: line,
        channel: "assistant",
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    turn.nativeSessionId ??= this.nativeSessionIdOf(record);
    const events = this.translateNativeEvent(state.summary.sessionId, turn, record);
    for (const ev of events) {
      if (ev.type === "turn.delta" && ev.channel !== "thinking") {
        turn.outputParts.push(ev.text);
      }
      if (
        ev.type === "turn.completed" ||
        ev.type === "turn.failed" ||
        ev.type === "turn.interrupted"
      ) {
        turn.terminalEmitted = true;
        turn.failed = ev.type === "turn.failed";
        this.clearActiveTurn(state, turn);
      }
      this.emit(ev);
    }
  }

  protected onSessionStarted(_session: CliSessionState): (() => void) | undefined {
    return undefined;
  }

  /** Called when a session's project token was renewed, before its next turn. */
  protected onMcpInjectionUpdated(_session: CliSessionState): void {}

  /** Reads the CLI's own conversation id from an event, when it carries one. */
  protected abstract nativeSessionIdOf(payload: Record<string, unknown>): string | undefined;
  protected abstract modelDiscoveryArgs(): string[];
  protected abstract buildTurnSpec(
    selection: AgentModelSelection,
    prompt: string,
    session?: CliSessionState,
  ): CliTurnSpec;
  protected abstract translateNativeEvent(
    sessionId: string,
    turn: ActiveTurnState,
    payload: Record<string, unknown>,
  ): ProviderRuntimeEvent[];
}
