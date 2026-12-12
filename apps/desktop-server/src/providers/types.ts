/**
 * `ProviderAdapter` contract for local agent CLIs (P11-4, `DESKTOP_AGENTS.md §3.2`).
 */
import type {
  AgentModelSelection,
  AgentProvider,
  ModelCatalogEntry,
  ProviderAdapterCapabilities,
  ProviderDetectionStatus,
  ProviderRuntimeEvent,
  ProviderSessionSummary,
} from "@zerocanvas/protocol";

export type ProviderConfigOverride = {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
};

export type StartSessionInput = {
  cwd: string;
  selection: AgentModelSelection;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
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
  decision: "approve" | "deny";
  answer?: string;
};

export type ProviderEventListener = (event: ProviderRuntimeEvent) => void | Promise<void>;

export interface ProviderAdapter {
  readonly provider: AgentProvider;
  readonly capabilities: ProviderAdapterCapabilities;

  probe(config?: ProviderConfigOverride): Promise<ProviderDetectionStatus>;
  discoverModels?(config?: ProviderConfigOverride): Promise<readonly ModelCatalogEntry[]>;

  startSession(input: StartSessionInput): Promise<ProviderSessionSummary>;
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
