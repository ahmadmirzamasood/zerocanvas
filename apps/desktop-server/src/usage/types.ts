/**
 * Live provider usage fetcher contracts and multi-account isolation types
 * (P11-6, `docs/engineering/DESKTOP_AGENTS.md §6.1`).
 */
import type {
  AgentProvider,
  ProviderInstanceId,
  ProviderUsageSnapshot,
} from "@zerocanvas/protocol";

export type ProviderAccountConfig = {
  provider: AgentProvider;
  /** Optional stable local account identifier for multi-account isolation. */
  instanceId?: ProviderInstanceId;
  /** Optional display label (e.g. "work" or "personal"). */
  label?: string;
  /** Account-specific config directory (maps to `CLAUDE_CONFIG_DIR` / `CODEX_HOME`). */
  configDir?: string;
  /** Account-specific environment overrides (never logged or returned to clients). */
  env?: Readonly<Record<string, string>>;
  /** Optional explicit CLI binary path override. */
  binaryPath?: string;
  /**
   * When true, ambient provider credential env vars are stripped before applying account overrides
   * so multiple accounts never mix credentials. Defaults to `true` when `instanceId` is set.
   */
  isolateCredentials?: boolean;
};

export type ProviderUsageFetchContext = {
  provider: AgentProvider;
  instanceId?: ProviderInstanceId;
  configDir?: string;
  /** Isolated environment prepared specifically for this account/request. */
  env: NodeJS.ProcessEnv;
  isolateCredentials: boolean;
  binaryPath?: string;
  timeoutMs?: number;
};

export interface ProviderUsageFetcher {
  readonly provider: AgentProvider;
  /**
   * Returns an opaque, non-secret fingerprint of the active credentials for `ctx`.
   * When the fingerprint changes (e.g. account switch or re-login), cached snapshots
   * are invalidated immediately before TTL expiry.
   */
  cacheKey?(ctx: ProviderUsageFetchContext): string | null | Promise<string | null>;
  /**
   * Fetches the current quota snapshot for `ctx`.
   * Implementations MUST be non-throwing and return a valid `ProviderUsageSnapshot`
   * (`status: "ok" | "needs-auth" | "unavailable" | "error"`).
   */
  fetch(ctx: ProviderUsageFetchContext): Promise<ProviderUsageSnapshot>;
}
