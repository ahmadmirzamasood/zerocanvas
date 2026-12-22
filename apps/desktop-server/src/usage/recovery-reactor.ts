/**
 * Rate-limit auto-recovery reactor (P11-7, `docs/engineering/DESKTOP_AGENTS.md §6.2`).
 *
 * Arms a `UsageLimitRecovery` record bound to `bindingKey`, `recoveryIdentity`, and `policyEpoch`
 * whenever an active turn fails with a `resetAt` refusal. Enforces the user Stop cancellation
 * fence (`usageLimitRecoveryCancelledTurnId`) so late terminal failures can never re-arm recovery,
 * and refuses to auto-resume if the account credentials, launch config, or policy epoch changed.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  type AgentModelSelection,
  type AgentProvider,
  type McpInjectionTransport,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type UsageLimitRecovery,
  type UsageLimitRecoveryFields,
  usageLimitRecoverySchema,
} from "@zerocanvas/protocol";

export type SessionBindingContext = {
  sessionId: string;
  provider: AgentProvider;
  providerInstanceId: ProviderInstanceId;
  model: string;
  selection: AgentModelSelection;
  cwd: string;
  projectId?: string;
  binaryPath?: string;
  mcpTransport?: McpInjectionTransport;
};

export type RecoveryBindingInput = {
  provider: AgentProvider;
  providerInstanceId: ProviderInstanceId;
  model: string;
  cwd: string;
  projectId?: string;
  binaryPath?: string;
  mcpTransport?: McpInjectionTransport;
  credentialFingerprint: string;
  selectionOptions?: unknown;
};

export type RecoveryIdentityInput = {
  sessionId: string;
  turnId: string;
  provider: AgentProvider;
  providerInstanceId: ProviderInstanceId;
  bindingKey: string;
  policyEpoch: number;
};

export type PreparedTurnAdmission = {
  admissionSequence: number;
  bindingKey: string;
  policyEpoch: number;
  selection: AgentModelSelection;
  startedAt: string;
};

export type RecoveryStateUpdate = {
  sessionId: string;
  recovery: UsageLimitRecovery | null;
  fields: UsageLimitRecoveryFields;
  reason?: string;
};

export type RecoveryStateListener = (update: RecoveryStateUpdate) => void;

export type UsageLimitRecoveryReactorOptions = {
  getCredentialFingerprint: (
    provider: AgentProvider,
    instanceId: ProviderInstanceId,
  ) => Promise<string> | string;
  dispatchResume: (input: {
    sessionId: string;
    prompt: string;
    selection: AgentModelSelection;
    recovery: UsageLimitRecovery;
  }) => Promise<{ turnId: string }>;
  isSessionResumable?: (sessionId: string) => boolean;
  now?: () => number;
  resumeBufferMs?: number;
  buildResumePrompt?: (lastPrompt: string | null) => string;
};

type SessionRecoveryState = {
  binding: SessionBindingContext;
  policyEpochOffset: number;
  admissionSequence: number;
  activeTurnId: string | null;
  activeTurnStartedAt: string | null;
  lastPrompt: string | null;
  fields: UsageLimitRecoveryFields;
  timer: ReturnType<typeof setTimeout> | null;
  terminalTurnIds: Set<string>;
};

const DEFAULT_RESUME_PROMPT =
  "Continue from where you left off before the provider rate limit pause.";

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
}

/**
 * Computes an opaque, non-secret SHA-256 fingerprint binding a recovery to the exact provider
 * account, model, launch configuration, and credential fingerprint.
 */
export function computeRecoveryBindingKey(input: RecoveryBindingInput): string {
  const hash = createHash("sha256");
  const parts = [
    input.provider,
    input.providerInstanceId,
    input.model,
    input.cwd,
    input.projectId ?? "",
    input.binaryPath ?? "",
    input.mcpTransport ?? "",
    input.credentialFingerprint,
    canonicalizeJson(input.selectionOptions ?? {}),
  ];
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex").slice(0, 24)}`;
}

/**
 * Computes an opaque identity hash binding a `UsageLimitRecovery` record to its session, turn,
 * provider account, bindingKey, and policyEpoch.
 */
export function computeRecoveryIdentity(input: RecoveryIdentityInput): string {
  const hash = createHash("sha256");
  const parts = [
    input.sessionId,
    input.turnId,
    input.provider,
    input.providerInstanceId,
    input.bindingKey,
    String(input.policyEpoch),
  ];
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return `recid:${hash.digest("hex").slice(0, 24)}`;
}

function selectionsEqual(a: AgentModelSelection, b: AgentModelSelection): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    canonicalizeJson(a.options ?? {}) === canonicalizeJson(b.options ?? {})
  );
}

function cloneFields(fields: UsageLimitRecoveryFields): UsageLimitRecoveryFields {
  return {
    usageLimitRecoverySource: fields.usageLimitRecoverySource
      ? { ...fields.usageLimitRecoverySource }
      : null,
    usageLimitRecovery: fields.usageLimitRecovery ? { ...fields.usageLimitRecovery } : null,
    usageLimitRecoveryCancelledTurnId: fields.usageLimitRecoveryCancelledTurnId ?? null,
    usageLimitRecoveryCancelledAt: fields.usageLimitRecoveryCancelledAt ?? null,
    usageLimitRecoveryLastResetAt: fields.usageLimitRecoveryLastResetAt ?? null,
  };
}

export class UsageLimitRecoveryReactor {
  private readonly getCredentialFingerprint: UsageLimitRecoveryReactorOptions["getCredentialFingerprint"];
  private readonly dispatchResume: UsageLimitRecoveryReactorOptions["dispatchResume"];
  private readonly isSessionResumable?: UsageLimitRecoveryReactorOptions["isSessionResumable"];
  private readonly now: () => number;
  private readonly resumeBufferMs: number;
  private readonly buildResumePrompt: (lastPrompt: string | null) => string;

  private readonly sessions = new Map<string, SessionRecoveryState>();
  private readonly listeners = new Set<RecoveryStateListener>();
  private globalPolicyEpoch = 0;
  private disposed = false;

  constructor(options: UsageLimitRecoveryReactorOptions) {
    this.getCredentialFingerprint = options.getCredentialFingerprint;
    this.dispatchResume = options.dispatchResume;
    this.isSessionResumable = options.isSessionResumable;
    this.now = options.now ?? (() => Date.now());
    this.resumeBufferMs = Math.max(0, options.resumeBufferMs ?? 0);
    this.buildResumePrompt = options.buildResumePrompt ?? (() => DEFAULT_RESUME_PROMPT);
  }

  subscribe(listener: RecoveryStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPolicyEpoch(sessionId?: string): number {
    if (!sessionId) return this.globalPolicyEpoch;
    const session = this.sessions.get(sessionId);
    return this.globalPolicyEpoch + (session?.policyEpochOffset ?? 0);
  }

  bumpPolicyEpoch(sessionId?: string): number {
    if (!sessionId) {
      this.globalPolicyEpoch += 1;
      return this.globalPolicyEpoch;
    }
    const session = this.sessions.get(sessionId);
    if (!session) return this.globalPolicyEpoch;
    session.policyEpochOffset += 1;
    return this.effectivePolicyEpoch(session);
  }

  registerSession(
    input: Omit<SessionBindingContext, "providerInstanceId"> & {
      providerInstanceId?: ProviderInstanceId;
    },
  ): void {
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      this.clearTimer(existing);
    }
    this.sessions.set(input.sessionId, {
      binding: {
        ...input,
        providerInstanceId: input.providerInstanceId ?? "default",
      },
      policyEpochOffset: 0,
      admissionSequence: 0,
      activeTurnId: null,
      activeTurnStartedAt: null,
      lastPrompt: null,
      fields: {
        usageLimitRecoverySource: null,
        usageLimitRecovery: null,
        usageLimitRecoveryCancelledTurnId: null,
        usageLimitRecoveryCancelledAt: null,
        usageLimitRecoveryLastResetAt: null,
      },
      timer: null,
      terminalTurnIds: new Set<string>(),
    });
  }

  updateSessionBinding(
    sessionId: string,
    patch: Partial<
      Pick<
        SessionBindingContext,
        | "providerInstanceId"
        | "selection"
        | "model"
        | "cwd"
        | "projectId"
        | "binaryPath"
        | "mcpTransport"
      >
    >,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    const prev = session.binding;
    const nextSelection = patch.selection ?? prev.selection;
    const nextModel = patch.model ?? patch.selection?.model ?? prev.model;
    const nextInstanceId = patch.providerInstanceId ?? prev.providerInstanceId;
    const nextCwd = patch.cwd ?? prev.cwd;
    const nextProjectId = "projectId" in patch ? patch.projectId : prev.projectId;
    const nextBinaryPath = "binaryPath" in patch ? patch.binaryPath : prev.binaryPath;
    const nextTransport = "mcpTransport" in patch ? patch.mcpTransport : prev.mcpTransport;

    const changed =
      nextInstanceId !== prev.providerInstanceId ||
      nextModel !== prev.model ||
      !selectionsEqual(nextSelection, prev.selection) ||
      nextCwd !== prev.cwd ||
      nextProjectId !== prev.projectId ||
      nextBinaryPath !== prev.binaryPath ||
      nextTransport !== prev.mcpTransport;

    if (!changed) return false;

    session.binding = {
      ...prev,
      providerInstanceId: nextInstanceId,
      selection: nextSelection,
      model: nextModel,
      cwd: nextCwd,
      projectId: nextProjectId,
      binaryPath: nextBinaryPath,
      mcpTransport: nextTransport,
    };
    session.policyEpochOffset += 1;
    return true;
  }

  removeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clearTimer(session);
    this.sessions.delete(sessionId);
  }

  getState(sessionId: string): RecoveryStateUpdate | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const fields = cloneFields(session.fields);
    return {
      sessionId,
      recovery: fields.usageLimitRecovery ?? null,
      fields,
    };
  }

  /**
   * Computes and freezes the turn's bindingKey and policyEpoch right before dispatching `sendTurn`.
   * If a waiting recovery existed on this session, starting a new manual turn cancels it.
   */
  async prepareTurnAdmission(
    sessionId: string,
    selectionOverride?: AgentModelSelection,
  ): Promise<PreparedTurnAdmission | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    if (selectionOverride && !selectionsEqual(selectionOverride, session.binding.selection)) {
      this.updateSessionBinding(sessionId, {
        selection: selectionOverride,
        model: selectionOverride.model,
      });
    }

    if (session.fields.usageLimitRecovery?.state === "waiting") {
      this.clearTimer(session);
      session.fields.usageLimitRecovery = null;
      this.emitState(session);
    }

    const bindingKey = await this.computeCurrentBindingKey(session);
    const policyEpoch = this.effectivePolicyEpoch(session);
    session.admissionSequence += 1;
    return {
      admissionSequence: session.admissionSequence,
      bindingKey,
      policyEpoch,
      selection: session.binding.selection,
      startedAt: new Date(this.now()).toISOString(),
    };
  }

  /** Records the admitted turn synchronously after `sendTurn` returns its `turnId`. */
  commitTurnAdmission(
    sessionId: string,
    turnId: string,
    prompt: string,
    prepared: PreparedTurnAdmission,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const recoveryIdentity = computeRecoveryIdentity({
      sessionId,
      turnId,
      provider: session.binding.provider,
      providerInstanceId: session.binding.providerInstanceId,
      bindingKey: prepared.bindingKey,
      policyEpoch: prepared.policyEpoch,
    });

    session.activeTurnId = turnId;
    session.activeTurnStartedAt = prepared.startedAt;
    session.lastPrompt = prompt;
    session.fields.usageLimitRecoverySource = {
      admissionSequence: prepared.admissionSequence,
      turnId,
      bindingKey: prepared.bindingKey,
      recoveryIdentity,
      policyEpoch: prepared.policyEpoch,
    };
  }

  /**
   * Records a user Stop (`session.interrupt` / `session.stop`). Sets the cancellation fence
   * (`usageLimitRecoveryCancelledTurnId`) so any late `turn.failed` event carrying a `resetAt`
   * from that turn can never re-arm recovery.
   */
  recordUserStop(sessionId: string, turnId?: string): RecoveryStateUpdate | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    const targetTurnId =
      turnId ??
      session.activeTurnId ??
      session.fields.usageLimitRecovery?.resumedTurnId ??
      session.fields.usageLimitRecovery?.turnId ??
      session.fields.usageLimitRecoverySource?.turnId ??
      null;

    const hadRecovery = Boolean(session.fields.usageLimitRecovery);
    if (targetTurnId) {
      session.fields.usageLimitRecoveryCancelledTurnId = targetTurnId;
      session.fields.usageLimitRecoveryCancelledAt = new Date(this.now()).toISOString();
    }
    this.clearTimer(session);
    session.fields.usageLimitRecovery = null;

    const update = this.buildUpdate(session, hadRecovery ? "Auto-resume cancelled." : undefined);
    if (hadRecovery) {
      this.emitUpdate(update);
    }
    return update;
  }

  /** Cancels a currently armed recovery from the `UsageLimitPauseDivider` Cancel button. */
  cancelRecovery(sessionId: string, recoveryId?: string): RecoveryStateUpdate | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    const current = session.fields.usageLimitRecovery;
    if (!current) {
      return this.buildUpdate(session);
    }
    if (recoveryId && current.id !== recoveryId) {
      return this.buildUpdate(session);
    }

    session.fields.usageLimitRecoveryCancelledTurnId = current.turnId;
    session.fields.usageLimitRecoveryCancelledAt = new Date(this.now()).toISOString();
    this.clearTimer(session);
    session.fields.usageLimitRecovery = null;

    const update = this.buildUpdate(session, "Auto-resume cancelled.");
    this.emitUpdate(update);
    return update;
  }

  async handleProviderEvent(event: ProviderRuntimeEvent): Promise<void> {
    if (this.disposed) return;
    const session = this.sessions.get(event.sessionId);
    if (!session) return;

    if (event.type === "session.stopped") {
      this.recordUserStop(event.sessionId);
      return;
    }

    if (event.type === "turn.started") {
      session.activeTurnId = event.turnId;
      return;
    }

    if (event.type === "turn.completed" || event.type === "turn.interrupted") {
      session.terminalTurnIds.add(event.turnId);
      if (session.activeTurnId === event.turnId) {
        session.activeTurnId = null;
      }
      if (
        session.fields.usageLimitRecovery &&
        (session.fields.usageLimitRecovery.resumedTurnId === event.turnId ||
          session.fields.usageLimitRecovery.state === "resuming")
      ) {
        this.clearTimer(session);
        session.fields.usageLimitRecovery = null;
        this.emitState(session);
      }
      return;
    }

    if (event.type === "turn.failed") {
      session.terminalTurnIds.add(event.turnId);
      if (session.activeTurnId === event.turnId) {
        session.activeTurnId = null;
      }

      if (event.resetAt && Number.isFinite(Date.parse(event.resetAt))) {
        await this.armRecovery(session, event.turnId, event.resetAt);
        return;
      }

      if (
        session.fields.usageLimitRecovery &&
        session.fields.usageLimitRecovery.resumedTurnId === event.turnId
      ) {
        this.clearTimer(session);
        session.fields.usageLimitRecovery = null;
        this.emitState(session);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const session of this.sessions.values()) {
      this.clearTimer(session);
    }
    this.sessions.clear();
    this.listeners.clear();
  }

  private effectivePolicyEpoch(session: SessionRecoveryState): number {
    return this.globalPolicyEpoch + session.policyEpochOffset;
  }

  private async computeCurrentBindingKey(session: SessionRecoveryState): Promise<string> {
    const credentialFingerprint = await this.getCredentialFingerprint(
      session.binding.provider,
      session.binding.providerInstanceId,
    );
    return computeRecoveryBindingKey({
      provider: session.binding.provider,
      providerInstanceId: session.binding.providerInstanceId,
      model: session.binding.model,
      cwd: session.binding.cwd,
      projectId: session.binding.projectId,
      binaryPath: session.binding.binaryPath,
      mcpTransport: session.binding.mcpTransport,
      credentialFingerprint,
      selectionOptions: session.binding.selection.options,
    });
  }

  private async armRecovery(
    session: SessionRecoveryState,
    turnId: string,
    resetAt: string,
  ): Promise<void> {
    if (this.disposed || this.sessions.get(session.binding.sessionId) !== session) return;

    // Stop cancellation fence: a user Stop before terminal failure prevents arming.
    if (session.fields.usageLimitRecoveryCancelledTurnId === turnId) {
      return;
    }

    const currentBindingKey = await this.computeCurrentBindingKey(session);
    const currentEpoch = this.effectivePolicyEpoch(session);

    // Re-check after awaiting fingerprint in case Stop or removal happened concurrently.
    if (
      this.disposed ||
      this.sessions.get(session.binding.sessionId) !== session ||
      session.fields.usageLimitRecoveryCancelledTurnId === turnId
    ) {
      return;
    }

    const source = session.fields.usageLimitRecoverySource;
    if (
      source &&
      source.turnId === turnId &&
      (source.bindingKey !== currentBindingKey || source.policyEpoch !== currentEpoch)
    ) {
      this.clearTimer(session);
      session.fields.usageLimitRecovery = null;
      this.emitState(
        session,
        "Auto-resume skipped because the provider account or launch configuration changed.",
      );
      return;
    }

    const recoveryIdentity = computeRecoveryIdentity({
      sessionId: session.binding.sessionId,
      turnId,
      provider: session.binding.provider,
      providerInstanceId: session.binding.providerInstanceId,
      bindingKey: currentBindingKey,
      policyEpoch: currentEpoch,
    });

    const nowIso = new Date(this.now()).toISOString();
    const recovery = usageLimitRecoverySchema.parse({
      id: `rec_${randomUUID()}`,
      turnId,
      resetAt,
      autoResume: true,
      state: "waiting",
      provider: session.binding.provider,
      providerInstanceId: session.binding.providerInstanceId,
      model: session.binding.model,
      bindingKey: currentBindingKey,
      recoveryIdentity,
      policyEpoch: currentEpoch,
      goalStartedAt: session.activeTurnStartedAt ?? nowIso,
      goalPausedAt: nowIso,
    });

    this.clearTimer(session);
    session.fields.usageLimitRecovery = recovery;
    session.fields.usageLimitRecoveryLastResetAt = resetAt;
    this.emitState(session);

    const delayMs = Math.max(0, Date.parse(resetAt) - this.now() + this.resumeBufferMs);
    const timer = setTimeout(() => {
      void this.attemptResume(session.binding.sessionId, recovery.id);
    }, delayMs);
    timer.unref();
    session.timer = timer;
  }

  private async attemptResume(sessionId: string, recoveryId: string): Promise<void> {
    if (this.disposed) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.clearTimer(session);
    const recovery = session.fields.usageLimitRecovery;
    if (!recovery || recovery.id !== recoveryId || recovery.state !== "waiting") {
      return;
    }

    if (session.fields.usageLimitRecoveryCancelledTurnId === recovery.turnId) {
      session.fields.usageLimitRecovery = null;
      this.emitState(session, "Auto-resume cancelled.");
      return;
    }

    if (this.isSessionResumable && !this.isSessionResumable(sessionId)) {
      session.fields.usageLimitRecovery = null;
      this.emitState(session, "Auto-resume skipped because the session is no longer available.");
      return;
    }

    const currentBindingKey = await this.computeCurrentBindingKey(session);
    const currentEpoch = this.effectivePolicyEpoch(session);

    // Re-check after awaiting fingerprint in case user cancelled or stopped concurrently.
    if (
      this.disposed ||
      this.sessions.get(sessionId) !== session ||
      session.fields.usageLimitRecovery?.id !== recoveryId ||
      session.fields.usageLimitRecovery.state !== "waiting" ||
      session.fields.usageLimitRecoveryCancelledTurnId === recovery.turnId
    ) {
      return;
    }

    const expectedIdentity = computeRecoveryIdentity({
      sessionId,
      turnId: recovery.turnId,
      provider: session.binding.provider,
      providerInstanceId: session.binding.providerInstanceId,
      bindingKey: currentBindingKey,
      policyEpoch: currentEpoch,
    });

    if (
      currentBindingKey !== recovery.bindingKey ||
      currentEpoch !== recovery.policyEpoch ||
      (recovery.recoveryIdentity && expectedIdentity !== recovery.recoveryIdentity)
    ) {
      session.fields.usageLimitRecovery = null;
      this.emitState(
        session,
        "Auto-resume refused because the provider account or launch configuration changed.",
      );
      return;
    }

    const resuming: UsageLimitRecovery = {
      ...recovery,
      state: "resuming",
    };
    session.fields.usageLimitRecovery = resuming;
    this.emitState(session);

    const prompt = this.buildResumePrompt(session.lastPrompt);
    session.admissionSequence += 1;
    const prepared: PreparedTurnAdmission = {
      admissionSequence: session.admissionSequence,
      bindingKey: currentBindingKey,
      policyEpoch: currentEpoch,
      selection: session.binding.selection,
      startedAt: new Date(this.now()).toISOString(),
    };

    try {
      const { turnId } = await this.dispatchResume({
        sessionId,
        prompt,
        selection: session.binding.selection,
        recovery: resuming,
      });

      if (this.disposed || this.sessions.get(sessionId) !== session) return;
      this.commitTurnAdmission(sessionId, turnId, prompt, prepared);

      if (session.fields.usageLimitRecovery?.id !== recoveryId) {
        return;
      }
      if (session.terminalTurnIds.has(turnId)) {
        session.fields.usageLimitRecovery = null;
        this.emitState(session);
        return;
      }

      session.fields.usageLimitRecovery = {
        ...resuming,
        resumedTurnId: turnId,
      };
      this.emitState(session);
    } catch (err) {
      if (this.disposed || this.sessions.get(sessionId) !== session) return;
      if (session.fields.usageLimitRecovery?.id === recoveryId) {
        session.fields.usageLimitRecovery = null;
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? `Auto-resume failed: ${err.message.trim().slice(0, 200)}`
            : "Auto-resume failed to start the continuation turn.";
        this.emitState(session, msg);
      }
    }
  }

  private clearTimer(session: SessionRecoveryState): void {
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  }

  private buildUpdate(session: SessionRecoveryState, reason?: string): RecoveryStateUpdate {
    const fields = cloneFields(session.fields);
    return {
      sessionId: session.binding.sessionId,
      recovery: fields.usageLimitRecovery ?? null,
      fields,
      ...(reason ? { reason } : {}),
    };
  }

  private emitState(session: SessionRecoveryState, reason?: string): void {
    this.emitUpdate(this.buildUpdate(session, reason));
  }

  private emitUpdate(update: RecoveryStateUpdate): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(update);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
