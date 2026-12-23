/**
 * `ProviderAdapter` contract for local agent CLIs (P11-4, `DESKTOP_AGENTS.md §3.2`).
 */
import type {
  AgentApprovalDecision,
  AgentModelSelection,
  AgentProvider,
  McpInjectionTransport,
  ModelCatalogEntry,
  ProviderAdapterCapabilities,
  ProviderDetectionStatus,
  ProviderRuntimeEvent,
  ProviderSessionSummary,
  ZEROCANVAS_MCP_SERVER_NAME,
} from "@zerocanvas/protocol";

export type McpServerInjection =
  | {
      name: typeof ZEROCANVAS_MCP_SERVER_NAME;
      transport: "http";
      url: string;
      bearerToken: string;
      projectId: string;
    }
  | {
      name: typeof ZEROCANVAS_MCP_SERVER_NAME;
      transport: "stdio";
      command: string;
      args: string[];
      env: Record<string, string>;
      projectId: string;
    };

export type ProviderConfigOverride = {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
};

export type ExternalMcpServerDescriptor =
  | {
      name: string;
      transport: "http";
      url: string;
      headers?: Record<string, string>;
    }
  | {
      name: string;
      transport: "stdio";
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
    };

export type StartSessionInput = {
  cwd: string;
  selection: AgentModelSelection;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  projectId?: string;
  mcpInjection?: McpServerInjection;
  mcpTransport?: McpInjectionTransport;
  /** Stable snapshot of desktop-only outbound MCP connectors attached at session start. */
  extraMcpServers?: readonly ExternalMcpServerDescriptor[];
};

export type SendTurnInput = {
  sessionId: string;
  prompt: string;
  selection?: AgentModelSelection;
};

export type SteerTurnInput = {
  sessionId: string;
  turnId: string;
  prompt: string;
};

export type ApprovalResponseInput = {
  sessionId: string;
  requestId: string;
  decision: AgentApprovalDecision;
};

export type ProviderEventListener = (event: ProviderRuntimeEvent) => void | Promise<void>;

export interface ProviderAdapter {
  readonly provider: AgentProvider;
  readonly capabilities: ProviderAdapterCapabilities;

  probe(config?: ProviderConfigOverride): Promise<ProviderDetectionStatus>;
  discoverModels?(config?: ProviderConfigOverride): Promise<readonly ModelCatalogEntry[]>;

  startSession(input: StartSessionInput): Promise<ProviderSessionSummary>;
  /** Replaces a session's project MCP credentials (short-lived tokens are renewed per turn). */
  updateMcpInjection?(sessionId: string, injection: McpServerInjection): void;
  listSessions(): readonly ProviderSessionSummary[];
  inspectSession(sessionId: string): ProviderSessionSummary | null;
  sendTurn(input: SendTurnInput): Promise<{ turnId: string }>;
  steerTurn?(input: SteerTurnInput): Promise<void>;
  interruptTurn(sessionId: string, turnId?: string): Promise<void>;
  respondToApproval?(input: ApprovalResponseInput): Promise<void>;
  stopSession(sessionId: string): Promise<void>;
  stopAll(): Promise<void>;

  subscribe(listener: ProviderEventListener): () => void;
}
