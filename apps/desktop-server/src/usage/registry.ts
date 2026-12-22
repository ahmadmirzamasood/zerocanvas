/**
 * `ProviderUsageRegistry`: coordinates non-throwing `ProviderUsageFetcher` instances with
 * strict `ProviderInstanceId` multi-account isolation and immediate `cacheKey` invalidation
 * (P11-6, `docs/engineering/DESKTOP_AGENTS.md §6.1`).
 */
import {
  type AgentProvider,
  type ProviderInstanceId,
  type ProviderUsageSnapshot,
  providerUsageSnapshotSchema,
} from "@zerocanvas/protocol";
import { ClaudeUsageFetcher } from "./claude-fetcher.ts";
import { CodexUsageFetcher } from "./codex-fetcher.ts";
import {
  buildIsolatedEnv,
  fingerprintCredentialSource,
  sanitizeUsageDetail,
} from "./credentials.ts";
import type {
  ProviderAccountConfig,
  ProviderUsageFetchContext,
  ProviderUsageFetcher,
} from "./types.ts";

const DEFAULT_CACHE_TTL_MS = 60_000;

type CachedUsageEntry = {
  cacheKey: string | null;
  expiresAt: number;
  snapshot: ProviderUsageSnapshot;
};

export type ProviderUsageRegistryOptions = {
  fetchers?: readonly ProviderUsageFetcher[];
  accounts?: readonly ProviderAccountConfig[];
  /** Base process environment (override in tests to isolate PATH / ambient credentials). */
  env?: NodeJS.ProcessEnv;
  /** Cache TTL in milliseconds (default: 60s). */
  ttlMs?: number;
  /** Clock function for deterministic TTL tests. */
  now?: () => number;
  timeoutMs?: number;
};

export type FetchUsageOptions = {
  provider?: AgentProvider;
  instanceId?: ProviderInstanceId;
  force?: boolean;
};

function cacheSlotKey(provider: AgentProvider, instanceId?: ProviderInstanceId): string {
  return `${provider}:${instanceId ?? "default"}`;
}

export class ProviderUsageRegistry {
  private readonly fetchers = new Map<AgentProvider, ProviderUsageFetcher>();
  private readonly cache = new Map<string, CachedUsageEntry>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly timeoutMs?: number;
  private accounts: ProviderAccountConfig[];
  private readonly accountChangeListeners = new Set<() => void>();

  constructor(options: ProviderUsageRegistryOptions = {}) {
    this.baseEnv = options.env ?? process.env;
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs;
    this.accounts = [...(options.accounts ?? [])];

    const fetchers = options.fetchers ?? [new ClaudeUsageFetcher(), new CodexUsageFetcher()];
    for (const fetcher of fetchers) {
      this.fetchers.set(fetcher.provider, fetcher);
    }
  }

  getAccounts(): readonly ProviderAccountConfig[] {
    return [...this.accounts];
  }

  setAccounts(accounts: readonly ProviderAccountConfig[]): void {
    this.accounts = [...accounts];
    for (const listener of [...this.accountChangeListeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  onAccountsChanged(listener: () => void): () => void {
    this.accountChangeListeners.add(listener);
    return () => {
      this.accountChangeListeners.delete(listener);
    };
  }

  /**
   * Computes an opaque, non-secret fingerprint of the active credentials for a provider/account.
   * Used by `UsageLimitRecoveryReactor` to bind auto-resume to the exact credentials active when
   * the rate limit was hit (`docs/engineering/DESKTOP_AGENTS.md §6.2`).
   */
  async getCredentialFingerprint(
    provider: AgentProvider,
    instanceId?: ProviderInstanceId,
  ): Promise<string> {
    const normalizedInstance = instanceId && instanceId !== "default" ? instanceId : undefined;
    const configured =
      this.accounts.find(
        (account) =>
          account.provider === provider &&
          (normalizedInstance
            ? account.instanceId === normalizedInstance
            : !account.instanceId || account.instanceId === "default"),
      ) ?? null;

    const account: ProviderAccountConfig = configured ?? {
      provider,
      ...(normalizedInstance ? { instanceId: normalizedInstance } : {}),
      isolateCredentials: Boolean(normalizedInstance),
    };
    const isolateCredentials = account.isolateCredentials ?? Boolean(account.instanceId);
    const fetcher = this.fetchers.get(provider);
    if (fetcher?.cacheKey) {
      const ctx: ProviderUsageFetchContext = {
        provider,
        instanceId: account.instanceId,
        configDir: account.configDir,
        env: buildIsolatedEnv(this.baseEnv, account.env, isolateCredentials),
        isolateCredentials,
        binaryPath: account.binaryPath,
        timeoutMs: this.timeoutMs,
      };
      try {
        const key = await fetcher.cacheKey(ctx);
        if (key && key.length > 0) return key;
      } catch {
        // Fall through to deterministic config fingerprint below.
      }
    }

    return fingerprintCredentialSource([
      provider,
      account.instanceId ?? "default",
      account.configDir,
      account.binaryPath,
    ]);
  }

  invalidate(provider?: AgentProvider, instanceId?: ProviderInstanceId): void {
    if (!provider) {
      this.cache.clear();
      return;
    }
    if (instanceId) {
      this.cache.delete(cacheSlotKey(provider, instanceId));
      return;
    }
    const prefix = `${provider}:`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Fetches (or returns a valid cached) usage snapshot for a single provider account.
   * Never throws: fetcher exceptions become `status: "error"` snapshots.
   */
  async fetchForAccount(
    account: ProviderAccountConfig,
    options: { force?: boolean } = {},
  ): Promise<ProviderUsageSnapshot> {
    const fetcher = this.fetchers.get(account.provider);
    const nowMs = this.now();
    const fetchedAt = new Date(nowMs).toISOString();

    if (!fetcher) {
      return {
        provider: account.provider,
        ...(account.instanceId ? { instanceId: account.instanceId } : {}),
        status: "unavailable",
        fetchedAt,
        detail: "Usage polling is not implemented for this provider yet.",
        windows: [],
      };
    }

    const isolateCredentials = account.isolateCredentials ?? Boolean(account.instanceId);
    const ctx: ProviderUsageFetchContext = {
      provider: account.provider,
      instanceId: account.instanceId,
      configDir: account.configDir,
      env: buildIsolatedEnv(this.baseEnv, account.env, isolateCredentials),
      isolateCredentials,
      binaryPath: account.binaryPath,
      timeoutMs: this.timeoutMs,
    };

    const slot = cacheSlotKey(account.provider, account.instanceId);
    let currentCacheKey: string | null = null;
    if (fetcher.cacheKey) {
      try {
        currentCacheKey = await fetcher.cacheKey(ctx);
      } catch {
        currentCacheKey = null;
      }
    }

    const cached = this.cache.get(slot);
    if (cached) {
      const keyChanged = cached.cacheKey !== currentCacheKey;
      if (keyChanged) {
        // Active credentials changed (e.g. account switch): invalidate stale cache immediately.
        this.cache.delete(slot);
      } else if (!options.force && cached.expiresAt > nowMs) {
        return cached.snapshot;
      }
    }

    let snapshot: ProviderUsageSnapshot;
    try {
      const raw = await fetcher.fetch(ctx);
      const parsed = providerUsageSnapshotSchema.safeParse({
        ...raw,
        provider: account.provider,
        ...(account.instanceId ? { instanceId: account.instanceId } : {}),
      });
      snapshot = parsed.success
        ? parsed.data
        : {
            provider: account.provider,
            ...(account.instanceId ? { instanceId: account.instanceId } : {}),
            status: "error",
            fetchedAt,
            detail: "Provider usage fetcher returned an invalid snapshot.",
            windows: [],
          };
    } catch (err) {
      snapshot = {
        provider: account.provider,
        ...(account.instanceId ? { instanceId: account.instanceId } : {}),
        status: "error",
        fetchedAt,
        detail:
          sanitizeUsageDetail(err instanceof Error ? err.message : undefined) ??
          "Provider usage check failed.",
        windows: [],
      };
    }

    this.cache.set(slot, {
      cacheKey: currentCacheKey,
      expiresAt: nowMs + this.ttlMs,
      snapshot,
    });
    return snapshot;
  }

  /**
   * Fetches usage snapshots across all configured accounts (or default single account per
   * registered fetcher when no accounts are configured for that provider).
   */
  async fetchAll(options: FetchUsageOptions = {}): Promise<ProviderUsageSnapshot[]> {
    const targets = this.resolveTargets(options.provider, options.instanceId);
    return Promise.all(
      targets.map((account) => this.fetchForAccount(account, { force: options.force })),
    );
  }

  private resolveTargets(
    providerFilter?: AgentProvider,
    instanceFilter?: ProviderInstanceId,
  ): ProviderAccountConfig[] {
    const providers: AgentProvider[] = providerFilter
      ? [providerFilter]
      : [...this.fetchers.keys()];

    const targets: ProviderAccountConfig[] = [];
    for (const provider of providers) {
      const configured = this.accounts.filter((a) => a.provider === provider);
      if (configured.length > 0) {
        for (const account of configured) {
          if (!instanceFilter || account.instanceId === instanceFilter) {
            targets.push(account);
          }
        }
      } else if (!instanceFilter) {
        targets.push({ provider, isolateCredentials: false });
      }
    }
    return targets;
  }
}
