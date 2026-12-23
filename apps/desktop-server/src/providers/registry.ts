/**
 * Local `ProviderAdapter` registry, startup auto-detection coordinator, and runtime catalog cache
 * (P11-4, `DESKTOP_AGENTS.md §3–§4`).
 */
import {
  ACP_PROVIDERS,
  AGENT_PROVIDERS,
  type AgentProvider,
  type DesktopProvidersSnapshot,
  desktopProvidersSnapshotSchema,
  MCP_CLIENT_FOR_PROVIDER,
  type ProviderAdapterCapabilities,
  type ProviderDetectionStatus,
  type ProviderRuntimeEvent,
  type ProviderSessionSummary,
} from "@zerocanvas/protocol";
import { createAcpProviderAdapters } from "./acp-adapter.ts";
import { ModelDiscoveryCache } from "./catalog-cache.ts";
import { ClaudeCodeAdapter } from "./claude-adapter.ts";
import { CodexAdapter } from "./codex-adapter.ts";
import { probeProvider } from "./probe.ts";
import type { ProviderAdapter, ProviderConfigOverride, ProviderEventListener } from "./types.ts";

export type ProviderRegistryOptions = {
  adapters?: readonly ProviderAdapter[];
  providerConfigs?: Readonly<Partial<Record<AgentProvider, ProviderConfigOverride>>>;
  /** Shared fallback environment for probes (useful for tests isolating PATH). */
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  cacheFilePath?: string;
  cacheTtlMs?: number;
};

const isAcpProvider = (provider: AgentProvider | undefined): boolean =>
  ACP_PROVIDERS.some((p) => p === provider);

function fingerprintOf(status: ProviderDetectionStatus): string {
  return `${status.binaryPath ?? "none"}:${status.version ?? "unknown"}`;
}

export class ProviderRegistry {
  private readonly adapters = new Map<AgentProvider, ProviderAdapter>();
  private readonly providerConfigs: Readonly<
    Partial<Record<AgentProvider, ProviderConfigOverride>>
  >;
  private readonly defaultEnv?: NodeJS.ProcessEnv;
  private readonly probeTimeoutMs?: number;
  private readonly catalogCache: ModelDiscoveryCache;
  private readonly listeners = new Set<ProviderEventListener>();
  private readonly adapterUnsubs: Array<() => void> = [];

  private statuses = new Map<AgentProvider, ProviderDetectionStatus>();
  private fingerprints: Partial<Record<AgentProvider, string>> = {};
  private refreshedAt = new Date().toISOString();

  constructor(options: ProviderRegistryOptions = {}) {
    this.providerConfigs = options.providerConfigs ?? {};
    this.defaultEnv = options.env;
    this.probeTimeoutMs = options.probeTimeoutMs;
    this.catalogCache = new ModelDiscoveryCache({
      cacheFilePath: options.cacheFilePath,
      ttlMs: options.cacheTtlMs,
    });

    const adapters = options.adapters ?? [
      new ClaudeCodeAdapter({ defaultConfig: this.configFor("claudeAgent") }),
      new CodexAdapter({ defaultConfig: this.configFor("codex") }),
      ...createAcpProviderAdapters((provider) => this.configFor(provider)),
    ];

    for (const adapter of adapters) {
      this.adapters.set(adapter.provider, adapter);
      const unsub = adapter.subscribe((event) => this.broadcast(event));
      this.adapterUnsubs.push(unsub);
    }

    for (const provider of AGENT_PROVIDERS) {
      this.statuses.set(provider, {
        provider,
        installed: false,
        authenticated: false,
      });
    }
  }

  getAdapter(provider: AgentProvider): ProviderAdapter | null {
    return this.adapters.get(provider) ?? null;
  }

  /** Finds the adapter that owns a given sessionId. */
  findAdapterForSession(sessionId: string): ProviderAdapter | null {
    for (const adapter of this.adapters.values()) {
      if (adapter.inspectSession(sessionId)) return adapter;
    }
    return null;
  }

  listSessions(): ProviderSessionSummary[] {
    const out: ProviderSessionSummary[] = [];
    for (const adapter of this.adapters.values()) {
      out.push(...adapter.listSessions());
    }
    return out;
  }

  subscribe(listener: ProviderEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Runs non-interactive binary and auth probes across all registered providers in parallel,
   * and updates the local runtime model discovery cache for installed & authenticated adapters.
   */
  async refreshAll(
    options: {
      forceDiscovery?: boolean;
      /** Called before the ACP agents are done: each has to be started, which takes seconds. */
      onQuickChecks?: (snapshot: DesktopProvidersSnapshot) => void;
    } = {},
  ): Promise<DesktopProvidersSnapshot> {
    const checks = AGENT_PROVIDERS.map(async (provider) => {
      const cfg = this.configFor(provider);
      const adapter = this.adapters.get(provider);
      const status =
        adapter && MCP_CLIENT_FOR_PROVIDER[provider] // others are found, not started
          ? await adapter.probe(cfg)
          : await probeProvider(provider, {
              customBinaryPath: cfg.binaryPath,
              env: cfg.env,
              timeoutMs: cfg.probeTimeoutMs,
            });
      this.statuses.set(provider, status);
      return { provider, adapter, cfg, status };
    });
    if (options.onQuickChecks) {
      await Promise.all(checks.filter((_, i) => !isAcpProvider(AGENT_PROVIDERS[i])));
      options.onQuickChecks(this.getSnapshot());
    }
    const results = await Promise.all(checks);

    const nextFingerprints: Partial<Record<AgentProvider, string>> = {};
    for (const { provider, status } of results) {
      if (status.installed) {
        nextFingerprints[provider] = fingerprintOf(status);
      }
    }
    this.fingerprints = nextFingerprints;

    await Promise.all(
      results.map(async ({ provider, adapter, cfg, status }) => {
        if (
          !adapter?.discoverModels ||
          !adapter.capabilities.supportsRuntimeModelDiscovery ||
          !status.installed ||
          !status.authenticated
        ) {
          return;
        }
        const fp = nextFingerprints[provider] ?? "default";
        if (!options.forceDiscovery && this.catalogCache.isFresh(provider, fp)) {
          return;
        }
        try {
          const discovered = await adapter.discoverModels(cfg);
          if (discovered.length > 0) {
            this.catalogCache.setDiscovered(provider, fp, discovered);
          }
        } catch {
          // Runtime discovery failure keeps the static/cached catalog intact.
        }
      }),
    );

    this.refreshedAt = new Date().toISOString();
    return this.getSnapshot();
  }

  getSnapshot(): DesktopProvidersSnapshot {
    const providers = AGENT_PROVIDERS.map(
      (provider) =>
        this.statuses.get(provider) ?? {
          provider,
          installed: false,
          authenticated: false,
        },
    );
    const catalog = this.catalogCache.getMergedCatalog(this.fingerprints);
    const capabilities: Partial<Record<AgentProvider, ProviderAdapterCapabilities>> = {};
    for (const [provider, adapter] of this.adapters.entries()) {
      capabilities[provider] = adapter.capabilities;
    }

    return desktopProvidersSnapshotSchema.parse({
      providers,
      catalog,
      capabilities,
      refreshedAt: this.refreshedAt,
    });
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.adapters.values()].map((adapter) => adapter.stopAll()));
    for (const unsub of this.adapterUnsubs) unsub();
    this.adapterUnsubs.length = 0;
  }

  private configFor(provider: AgentProvider): ProviderConfigOverride {
    const override = this.providerConfigs[provider];
    return {
      binaryPath: override?.binaryPath,
      env: override?.env ?? this.defaultEnv,
      probeTimeoutMs: override?.probeTimeoutMs ?? this.probeTimeoutMs,
    };
  }

  private async broadcast(event: ProviderRuntimeEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch {
        // Isolate subscriber failures.
      }
    }
  }
}
