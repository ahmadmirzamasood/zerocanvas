/**
 * Shared ACP `ProviderAdapter` implementation for ACP-compatible local CLIs:
 * `cursor`, `devin`, `antigravity`, `grok`, `droid`, `opencode`
 * (P11-8, P11-12, `docs/engineering/DESKTOP_AGENTS.md §3.3`).
 */
import { randomUUID } from "node:crypto";
import {
  ACP_PROVIDERS,
  type AcpProvider,
  type AgentModelSelection,
  type ModelCatalogEntry,
  type ProviderAdapterCapabilities,
  type ProviderDetectionStatus,
  type ProviderRuntimeEvent,
  type ProviderSessionSummary,
} from "@zerocanvas/protocol";
import { checkAcpAgent } from "./acp-check.ts";
import type { AcpLaunch } from "./acp-connection.ts";
import { AcpSessionRuntime } from "./acp-runtime.ts";
import { BoundedEventQueue } from "./ingress-queue.ts";
import { PROVIDER_BINARY_NAMES, probeProvider, resolveBinary } from "./probe.ts";
import type {
  ApprovalResponseInput,
  ProviderAdapter,
  ProviderConfigOverride,
  ProviderEventListener,
  SendTurnInput,
  StartSessionInput,
} from "./types.ts";

/** How each agent is started in ACP mode, as published in the ACP registry. */
const ACP_LAUNCH: Readonly<
  Record<AcpProvider, { args: readonly string[]; env?: Readonly<Record<string, string>> }>
> = {
  cursor: { args: ["acp"] },
  devin: { args: ["acp"] },
  antigravity: { args: ["acp", "--process-per-session"] },
  grok: { args: ["agent", "stdio"] },
  droid: {
    args: ["exec", "--output-format", "acp-daemon"],
    env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
  },
  opencode: { args: ["acp"] },
};

const DEFAULT_CHECK_TIMEOUT_MS = 15_000;

export type AcpProviderAdapterOptions = {
  provider: AcpProvider;
  defaultConfig?: ProviderConfigOverride;
  startupTimeoutMs?: number;
  rpcTimeoutMs?: number;
  /** Wait after Stop before the agent is closed. */
  cancelGraceMs?: number;
  /** Limit for each step of the sign-in check. */
  checkTimeoutMs?: number;
  maxQueueSize?: number;
};

type AcpSessionEntry = {
  summary: ProviderSessionSummary;
  runtime: AcpSessionRuntime;
  selection: AgentModelSelection;
};

export class AcpProviderAdapter implements ProviderAdapter {
  readonly provider: AcpProvider;
  readonly capabilities: ProviderAdapterCapabilities = {
    supportsModelSwitch: true,
    supportsTurnSteer: false,
    supportsRuntimeModelDiscovery: true,
    supportsSkills: true,
    supportsSlashCommands: false,
    supportsUsagePolling: false,
  };

  private readonly defaultConfig?: ProviderConfigOverride;
  private readonly startupTimeoutMs?: number;
  private readonly rpcTimeoutMs?: number;
  private readonly cancelGraceMs?: number;
  private readonly checkTimeoutMs: number;
  private offeredModels: readonly ModelCatalogEntry[] = [];
  private readonly sessions = new Map<string, AcpSessionEntry>();
  private readonly listeners = new Set<ProviderEventListener>();
  private readonly eventQueue: BoundedEventQueue;

  constructor(options: AcpProviderAdapterOptions) {
    this.provider = options.provider;
    this.defaultConfig = options.defaultConfig;
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.rpcTimeoutMs = options.rpcTimeoutMs;
    this.cancelGraceMs = options.cancelGraceMs;
    this.checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    this.eventQueue = new BoundedEventQueue({
      maxSize: options.maxQueueSize ?? 256,
      onEvent: async (event) => {
        for (const listener of [...this.listeners]) {
          try {
            await listener(event);
          } catch {
            // Isolate subscriber failures.
          }
        }
      },
    });
  }

  private mergeConfig(config?: ProviderConfigOverride): ProviderConfigOverride {
    return {
      binaryPath: config?.binaryPath ?? this.defaultConfig?.binaryPath,
      env: config?.env ?? this.defaultConfig?.env,
      probeTimeoutMs: config?.probeTimeoutMs ?? this.defaultConfig?.probeTimeoutMs,
    };
  }

  async probe(config?: ProviderConfigOverride): Promise<ProviderDetectionStatus> {
    const merged = this.mergeConfig(config);
    const status = await probeProvider(this.provider, {
      customBinaryPath: merged.binaryPath,
      env: merged.env,
      timeoutMs: merged.probeTimeoutMs,
    });
    this.offeredModels = [];
    if (!status.installed || !status.binaryPath) return status;

    const { error: _error, problem: _problem, ...installed } = status;
    const check = await checkAcpAgent(
      this.launch(status.binaryPath, merged.env),
      this.checkTimeoutMs,
    );
    if (check.state === "ready") {
      this.offeredModels = check.models;
      return { ...installed, authenticated: true };
    }
    return {
      ...installed,
      problem: check.state,
      error:
        check.state === "signed-out"
          ? "CLI is installed but not signed in."
          : check.error.slice(0, 500),
    };
  }

  /** The sign-in check already asked the agent for its models. */
  async discoverModels(): Promise<readonly ModelCatalogEntry[]> {
    return this.offeredModels;
  }

  private launch(binaryPath: string, env: NodeJS.ProcessEnv = process.env): Omit<AcpLaunch, "cwd"> {
    const { args, env: extraEnv } = ACP_LAUNCH[this.provider];
    return { provider: this.provider, binaryPath, args, env: { ...env, ...extraEnv } };
  }

  async startSession(input: StartSessionInput): Promise<ProviderSessionSummary> {
    this.assertOwnSelection(input.selection);
    const merged = this.mergeConfig({ binaryPath: input.binaryPath, env: input.env });
    const resolved = resolveBinary(PROVIDER_BINARY_NAMES[this.provider], {
      customBinaryPath: merged.binaryPath,
      env: merged.env,
    });
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }

    const sessionId = randomUUID();
    const now = new Date().toISOString();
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
    const runtime = new AcpSessionRuntime({
      ...this.launch(resolved.path, merged.env),
      sessionId,
      cwd: input.cwd,
      mcpInjection: input.mcpInjection,
      extraMcpServers: input.extraMcpServers,
      startupTimeoutMs: this.startupTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
      cancelGraceMs: this.cancelGraceMs,
      onEvent: (event) => {
        this.syncSummaryFromEvent(summary, event);
        this.emit(event);
      },
    });

    await runtime.start();
    summary.updatedAt = new Date().toISOString();
    this.sessions.set(sessionId, { summary, runtime, selection: input.selection });

    this.emit({
      type: "session.started",
      sessionId,
      provider: this.provider,
      model: input.selection.model,
      timestamp: summary.updatedAt,
    });

    return { ...summary };
  }

  listSessions(): readonly ProviderSessionSummary[] {
    return [...this.sessions.values()].map((entry) => ({ ...entry.summary }));
  }

  inspectSession(sessionId: string): ProviderSessionSummary | null {
    const entry = this.sessions.get(sessionId);
    return entry ? { ...entry.summary } : null;
  }

  async sendTurn(input: SendTurnInput): Promise<{ turnId: string }> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) {
      throw new Error(`Session "${input.sessionId}" was not found.`);
    }
    if (entry.summary.status === "stopped") {
      throw new Error(`Session "${input.sessionId}" is already stopped.`);
    }
    if (input.selection) {
      this.assertOwnSelection(input.selection);
      entry.selection = input.selection;
    }
    // The agent crashed or had to be closed; carry on in a new process, without its memory.
    if (!entry.runtime.isRunning) {
      await entry.runtime.start();
      if (this.inspectSession(input.sessionId)?.status === "stopped") {
        await entry.runtime.stop();
        throw new Error(`Session "${input.sessionId}" is already stopped.`);
      }
    }
    return entry.runtime.sendTurn(input.prompt, entry.selection);
  }

  private assertOwnSelection(selection: AgentModelSelection): void {
    if (selection.provider !== this.provider) {
      throw new Error(
        `Selection provider "${selection.provider}" does not match adapter "${this.provider}".`,
      );
    }
  }

  async interruptTurn(sessionId: string, turnId?: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    entry?.runtime.interruptTurn(turnId);
  }

  async respondToApproval(input: ApprovalResponseInput): Promise<void> {
    const entry = this.sessions.get(input.sessionId);
    entry?.runtime.respondToApproval(input.requestId, input.decision);
  }

  async stopSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await entry.runtime.stop();
    if (entry.summary.status !== "stopped") {
      entry.summary.status = "stopped";
      entry.summary.activeTurnId = undefined;
      entry.summary.updatedAt = new Date().toISOString();
      this.emit({
        type: "session.stopped",
        sessionId,
        provider: this.provider,
        timestamp: entry.summary.updatedAt,
      });
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stopSession(id)));
  }

  subscribe(listener: ProviderEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private syncSummaryFromEvent(summary: ProviderSessionSummary, event: ProviderRuntimeEvent): void {
    summary.updatedAt = event.timestamp;
    if (event.type === "turn.started") {
      summary.status = "running";
      summary.activeTurnId = event.turnId;
      summary.model = event.model;
    } else if (
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.interrupted"
    ) {
      if (summary.status !== "stopped") {
        summary.status = "idle";
      }
      summary.activeTurnId = undefined;
    }
  }

  private emit(event: ProviderRuntimeEvent): void {
    this.eventQueue.enqueue(event);
  }
}

export function createAcpProviderAdapters(
  configFor: (provider: AcpProvider) => ProviderConfigOverride,
): AcpProviderAdapter[] {
  return ACP_PROVIDERS.map(
    (provider) =>
      new AcpProviderAdapter({
        provider,
        defaultConfig: configFor(provider),
      }),
  );
}
