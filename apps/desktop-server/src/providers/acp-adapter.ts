/**
 * Shared ACP `ProviderAdapter` implementation for ACP-compatible local CLIs:
 * `cursor`, `devin`, `antigravity`, `grok`, `droid`, `opencode`
 * (P11-8, `docs/engineering/DESKTOP_AGENTS.md §3.3`).
 */
import { randomUUID } from "node:crypto";
import {
  ACP_PROVIDERS,
  type AcpProvider,
  type ModelCatalogEntry,
  type ProviderAdapterCapabilities,
  type ProviderDetectionStatus,
  type ProviderRuntimeEvent,
  type ProviderSessionSummary,
} from "@zerocanvas/protocol";
import { AcpSessionRuntime } from "./acp-runtime.ts";
import { parseDiscoveredModelsJson } from "./cli-adapter-base.ts";
import { BoundedEventQueue } from "./ingress-queue.ts";
import { execCommand, PROVIDER_BINARY_NAMES, probeProvider, resolveBinary } from "./probe.ts";
import type {
  ApprovalResponseInput,
  ProviderAdapter,
  ProviderConfigOverride,
  ProviderEventListener,
  SendTurnInput,
  StartSessionInput,
} from "./types.ts";

/** Default CLI arguments used to launch each ACP-compatible agent in ACP stdio mode. */
export const ACP_PROVIDER_LAUNCH_ARGS: Readonly<Record<AcpProvider, readonly string[]>> = {
  cursor: ["acp"],
  devin: ["acp"],
  antigravity: ["acp"],
  grok: ["acp"],
  droid: ["acp"],
  opencode: ["acp"],
};

export type AcpProviderAdapterOptions = {
  provider: AcpProvider;
  defaultConfig?: ProviderConfigOverride;
  acpArgs?: readonly string[];
  startupTimeoutMs?: number;
  rpcTimeoutMs?: number;
  maxQueueSize?: number;
};

type AcpSessionEntry = {
  summary: ProviderSessionSummary;
  runtime: AcpSessionRuntime;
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
  private readonly acpArgs: readonly string[];
  private readonly startupTimeoutMs?: number;
  private readonly rpcTimeoutMs?: number;
  private readonly sessions = new Map<string, AcpSessionEntry>();
  private readonly listeners = new Set<ProviderEventListener>();
  private readonly eventQueue: BoundedEventQueue;

  constructor(options: AcpProviderAdapterOptions) {
    this.provider = options.provider;
    this.defaultConfig = options.defaultConfig;
    this.acpArgs = options.acpArgs ?? ACP_PROVIDER_LAUNCH_ARGS[options.provider];
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.rpcTimeoutMs = options.rpcTimeoutMs;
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
    const result = await execCommand(resolved.path, ["models", "--json"], {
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

    const sessionId = randomUUID();
    const now = new Date().toISOString();
    const projectId = input.projectId ?? input.mcpInjection?.projectId;
    const summary: ProviderSessionSummary = {
      sessionId,
      provider: this.provider,
      cwd: input.cwd,
      model: input.selection.model,
      status: "starting",
      ...(projectId ? { projectId } : {}),
      ...(input.mcpInjection
        ? { mcpInjected: true, mcpTransport: input.mcpInjection.transport }
        : {}),
      createdAt: now,
      updatedAt: now,
    };

    const runtime = new AcpSessionRuntime({
      provider: this.provider,
      sessionId,
      binaryPath: resolved.path,
      args: this.acpArgs,
      cwd: input.cwd,
      env: merged.env,
      selection: input.selection,
      mcpInjection: input.mcpInjection,
      extraMcpServers: input.extraMcpServers,
      startupTimeoutMs: this.startupTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
      onEvent: (event) => {
        this.syncSummaryFromEvent(summary, event);
        this.emit(event);
      },
    });

    await runtime.start();
    summary.status = "idle";
    summary.updatedAt = new Date().toISOString();
    this.sessions.set(sessionId, { summary, runtime });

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
      if (input.selection.provider !== this.provider) {
        throw new Error(
          `Selection provider "${input.selection.provider}" does not match adapter "${this.provider}".`,
        );
      }
      entry.summary.model = input.selection.model;
    }
    return entry.runtime.sendTurn(input.prompt, input.selection);
  }

  async interruptTurn(sessionId: string, turnId?: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await entry.runtime.interruptTurn(turnId);
  }

  async respondToApproval(input: ApprovalResponseInput): Promise<void> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) return;
    await entry.runtime.respondToApproval(input.requestId, input.decision, input.answer);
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
