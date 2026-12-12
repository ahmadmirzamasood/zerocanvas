import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentModelSelection,
  type AgentProvider,
  DESKTOP_WS_PROTOCOL,
  type DesktopWsServerMessage,
  desktopWsServerMessageSchema,
  type ProviderAdapterCapabilities,
  type ProviderDetectionStatus,
  type ProviderRuntimeEvent,
  type ProviderSessionSummary,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ProviderRegistry } from "../providers/registry.ts";
import type {
  ProviderAdapter,
  ProviderEventListener,
  SendTurnInput,
  StartSessionInput,
} from "../providers/types.ts";
import { createDesktopServer, type DesktopServerHandle } from "../server.ts";
import { ClaudeUsageFetcher } from "./claude-fetcher.ts";
import {
  computeRecoveryBindingKey,
  computeRecoveryIdentity,
  type RecoveryStateUpdate,
  UsageLimitRecoveryReactor,
} from "./recovery-reactor.ts";
import { ProviderUsageRegistry } from "./registry.ts";

const TEST_TOKEN = "r".repeat(48);
const TEST_ORIGIN = "http://localhost:3000";

const CLAUDE_SELECTION: AgentModelSelection = {
  provider: "claudeAgent",
  model: "claude-sonnet-5",
  options: { effort: "high" },
};

type ControlledTurnBehavior = (ctx: {
  sessionId: string;
  turnId: string;
  prompt: string;
  emit: (event: ProviderRuntimeEvent) => void;
  setIdle: () => void;
}) => void;

class ControllableMockAdapter implements ProviderAdapter {
  readonly provider: AgentProvider = "claudeAgent";
  readonly capabilities: ProviderAdapterCapabilities = {
    supportsModelSwitch: true,
    supportsTurnSteer: false,
    supportsRuntimeModelDiscovery: false,
    supportsSkills: true,
    supportsSlashCommands: true,
    supportsUsagePolling: true,
  };

  readonly sentTurns: Array<{ sessionId: string; turnId: string; prompt: string }> = [];
  readonly interruptedSessions: string[] = [];

  private readonly sessions = new Map<string, ProviderSessionSummary>();
  private readonly listeners = new Set<ProviderEventListener>();
  private turnSeq = 0;
  private sessionSeq = 0;
  private nextBehaviors: ControlledTurnBehavior[] = [];

  queueTurnBehavior(behavior: ControlledTurnBehavior): void {
    this.nextBehaviors.push(behavior);
  }

  async probe(): Promise<ProviderDetectionStatus> {
    return { provider: this.provider, installed: true, authenticated: true, version: "2.1.0" };
  }

  async startSession(input: StartSessionInput): Promise<ProviderSessionSummary> {
    this.sessionSeq += 1;
    const now = new Date().toISOString();
    const summary: ProviderSessionSummary = {
      sessionId: `mock-sess-${this.sessionSeq}`,
      provider: this.provider,
      cwd: input.cwd,
      model: input.selection.model,
      status: "idle",
      ...(input.projectId ? { projectId: input.projectId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(summary.sessionId, summary);
    this.emit({
      type: "session.started",
      sessionId: summary.sessionId,
      provider: this.provider,
      model: summary.model,
      timestamp: now,
    });
    return { ...summary };
  }

  listSessions(): readonly ProviderSessionSummary[] {
    return [...this.sessions.values()].map((s) => ({ ...s }));
  }

  inspectSession(sessionId: string): ProviderSessionSummary | null {
    const s = this.sessions.get(sessionId);
    return s ? { ...s } : null;
  }

  async sendTurn(input: SendTurnInput): Promise<{ turnId: string }> {
    const session = this.sessions.get(input.sessionId);
    if (!session) throw new Error(`Session "${input.sessionId}" not found.`);
    this.turnSeq += 1;
    const turnId = `mock-turn-${this.turnSeq}`;
    session.status = "running";
    session.activeTurnId = turnId;
    session.updatedAt = new Date().toISOString();
    this.sentTurns.push({ sessionId: input.sessionId, turnId, prompt: input.prompt });

    this.emit({
      type: "turn.started",
      sessionId: input.sessionId,
      turnId,
      provider: this.provider,
      model: session.model,
      timestamp: session.updatedAt,
    });

    const behavior = this.nextBehaviors.shift();
    if (behavior) {
      behavior({
        sessionId: input.sessionId,
        turnId,
        prompt: input.prompt,
        emit: (ev) => this.emit(ev),
        setIdle: () => {
          session.status = "idle";
          session.activeTurnId = undefined;
          session.updatedAt = new Date().toISOString();
        },
      });
    }

    return { turnId };
  }

  async interruptTurn(sessionId: string): Promise<void> {
    this.interruptedSessions.push(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      session.status = "idle";
      session.activeTurnId = undefined;
      session.updatedAt = new Date().toISOString();
    }
  }

  async stopSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.status = "stopped";
    session.activeTurnId = undefined;
    this.emit({
      type: "session.stopped",
      sessionId,
      provider: this.provider,
      timestamp: new Date().toISOString(),
    });
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.stopSession(id);
    }
  }

  subscribe(listener: ProviderEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: ProviderRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      void listener(event);
    }
  }
}

async function openDesktopWs(wsUrl: string): Promise<{
  ws: WebSocket;
  messages: DesktopWsServerMessage[];
  waitFor: (
    predicate: (msg: DesktopWsServerMessage) => boolean,
    timeoutMs?: number,
  ) => Promise<DesktopWsServerMessage>;
}> {
  const messages: DesktopWsServerMessage[] = [];
  const waiters: Array<{
    predicate: (msg: DesktopWsServerMessage) => boolean;
    resolve: (msg: DesktopWsServerMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const ws = new WebSocket(wsUrl, [DESKTOP_WS_PROTOCOL, TEST_TOKEN], {
    headers: { origin: TEST_ORIGIN },
  });

  ws.on("message", (raw) => {
    const parsed = desktopWsServerMessageSchema.parse(JSON.parse(raw.toString("utf8")));
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter?.predicate(parsed)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(parsed);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const waitFor = (
    predicate: (msg: DesktopWsServerMessage) => boolean,
    timeoutMs = 3_000,
  ): Promise<DesktopWsServerMessage> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message (${messages.length} received).`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  await waitFor((m) => m.type === "hello");
  return { ws, messages, waitFor };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("UsageLimitRecoveryReactor unit tests (P11-7)", () => {
  const reactors: UsageLimitRecoveryReactor[] = [];

  afterEach(() => {
    for (const reactor of reactors.splice(0)) {
      reactor.dispose();
    }
  });

  it("computes deterministic, non-secret bindingKey and recoveryIdentity hashes", () => {
    const base = computeRecoveryBindingKey({
      provider: "claudeAgent",
      providerInstanceId: "work",
      model: "claude-sonnet-5",
      cwd: "/repo",
      projectId: "proj_1",
      credentialFingerprint: "sha256:cred-a",
      selectionOptions: { effort: "high", fastMode: true },
    });
    const reorderedOptions = computeRecoveryBindingKey({
      provider: "claudeAgent",
      providerInstanceId: "work",
      model: "claude-sonnet-5",
      cwd: "/repo",
      projectId: "proj_1",
      credentialFingerprint: "sha256:cred-a",
      selectionOptions: { fastMode: true, effort: "high" },
    });
    const changedCred = computeRecoveryBindingKey({
      provider: "claudeAgent",
      providerInstanceId: "work",
      model: "claude-sonnet-5",
      cwd: "/repo",
      projectId: "proj_1",
      credentialFingerprint: "sha256:cred-b",
      selectionOptions: { effort: "high", fastMode: true },
    });

    expect(base).toBe(reorderedOptions);
    expect(base).not.toBe(changedCred);
    expect(base).toMatch(/^sha256:[0-9a-f]{24}$/);

    const id1 = computeRecoveryIdentity({
      sessionId: "sess-1",
      turnId: "turn-1",
      provider: "claudeAgent",
      providerInstanceId: "work",
      bindingKey: base,
      policyEpoch: 0,
    });
    const id2 = computeRecoveryIdentity({
      sessionId: "sess-1",
      turnId: "turn-1",
      provider: "claudeAgent",
      providerInstanceId: "work",
      bindingKey: base,
      policyEpoch: 1,
    });
    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^recid:[0-9a-f]{24}$/);
  });

  it("arms recovery on resetAt refusal, transitions waiting -> resuming, and clears on completion", async () => {
    const resumedCalls: Array<{ sessionId: string; prompt: string }> = [];
    const updates: RecoveryStateUpdate[] = [];
    let resumeSeq = 0;

    const reactor = new UsageLimitRecoveryReactor({
      getCredentialFingerprint: () => "sha256:acct-a",
      dispatchResume: async ({ sessionId, prompt }) => {
        resumedCalls.push({ sessionId, prompt });
        resumeSeq += 1;
        return { turnId: `resumed-${resumeSeq}` };
      },
    });
    reactors.push(reactor);
    reactor.subscribe((u) => updates.push(u));

    reactor.registerSession({
      sessionId: "sess-1",
      provider: "claudeAgent",
      providerInstanceId: "work",
      model: CLAUDE_SELECTION.model,
      selection: CLAUDE_SELECTION,
      cwd: "/repo",
      projectId: "proj_1",
    });

    const prepared = await reactor.prepareTurnAdmission("sess-1");
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    reactor.commitTurnAdmission("sess-1", "turn-1", "Build hero", prepared);

    const resetAt = new Date(Date.now() + 80).toISOString();
    await reactor.handleProviderEvent({
      type: "turn.failed",
      sessionId: "sess-1",
      turnId: "turn-1",
      code: "RATE_LIMIT",
      message: "Rate limit hit.",
      resetAt,
      timestamp: new Date().toISOString(),
    });

    const armed = reactor.getState("sess-1");
    expect(armed?.recovery?.state).toBe("waiting");
    expect(armed?.recovery?.bindingKey).toBe(prepared.bindingKey);
    expect(armed?.recovery?.policyEpoch).toBe(0);
    expect(armed?.recovery?.recoveryIdentity).toMatch(/^recid:/);

    await sleep(140);

    expect(resumedCalls).toHaveLength(1);
    expect(resumedCalls[0]?.sessionId).toBe("sess-1");
    expect(updates.some((u) => u.recovery?.state === "waiting")).toBe(true);
    expect(updates.some((u) => u.recovery?.state === "resuming")).toBe(true);
    expect(reactor.getState("sess-1")?.recovery?.resumedTurnId).toBe("resumed-1");

    await reactor.handleProviderEvent({
      type: "turn.completed",
      sessionId: "sess-1",
      turnId: "resumed-1",
      outputText: "Done!",
      timestamp: new Date().toISOString(),
    });
    expect(reactor.getState("sess-1")?.recovery).toBeNull();
  });

  it("enforces the Stop cancellation fence so late turn.failed with resetAt never arms", async () => {
    const resumedCalls: string[] = [];
    const reactor = new UsageLimitRecoveryReactor({
      getCredentialFingerprint: () => "sha256:acct-a",
      dispatchResume: async ({ sessionId }) => {
        resumedCalls.push(sessionId);
        return { turnId: "resumed-unexpected" };
      },
    });
    reactors.push(reactor);

    reactor.registerSession({
      sessionId: "sess-stop",
      provider: "claudeAgent",
      model: CLAUDE_SELECTION.model,
      selection: CLAUDE_SELECTION,
      cwd: "/repo",
    });

    const prepared = await reactor.prepareTurnAdmission("sess-stop");
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    reactor.commitTurnAdmission("sess-stop", "turn-stopped", "Design nav", prepared);

    // User clicks Stop before the CLI emits a late rate-limit refusal.
    reactor.recordUserStop("sess-stop", "turn-stopped");
    expect(reactor.getState("sess-stop")?.fields.usageLimitRecoveryCancelledTurnId).toBe(
      "turn-stopped",
    );

    const resetAt = new Date(Date.now() + 40).toISOString();
    await reactor.handleProviderEvent({
      type: "turn.failed",
      sessionId: "sess-stop",
      turnId: "turn-stopped",
      code: "RATE_LIMIT",
      message: "Late 429 refusal",
      resetAt,
      timestamp: new Date().toISOString(),
    });

    expect(reactor.getState("sess-stop")?.recovery).toBeNull();
    await sleep(90);
    expect(resumedCalls).toHaveLength(0);
  });

  it("refuses to resume when credential fingerprint or session config changes before resetAt", async () => {
    let activeCred = "sha256:acct-original";
    const resumedCalls: string[] = [];
    const reasons: string[] = [];

    const reactor = new UsageLimitRecoveryReactor({
      getCredentialFingerprint: () => activeCred,
      dispatchResume: async ({ sessionId }) => {
        resumedCalls.push(sessionId);
        return { turnId: "resumed-never" };
      },
    });
    reactors.push(reactor);
    reactor.subscribe((u) => {
      if (u.reason) reasons.push(u.reason);
    });

    reactor.registerSession({
      sessionId: "sess-bind",
      provider: "claudeAgent",
      providerInstanceId: "personal",
      model: CLAUDE_SELECTION.model,
      selection: CLAUDE_SELECTION,
      cwd: "/repo",
    });

    const prepared = await reactor.prepareTurnAdmission("sess-bind");
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    reactor.commitTurnAdmission("sess-bind", "turn-bind", "Style footer", prepared);

    const resetAt = new Date(Date.now() + 80).toISOString();
    await reactor.handleProviderEvent({
      type: "turn.failed",
      sessionId: "sess-bind",
      turnId: "turn-bind",
      code: "RATE_LIMIT",
      message: "Quota exhausted",
      resetAt,
      timestamp: new Date().toISOString(),
    });
    expect(reactor.getState("sess-bind")?.recovery?.state).toBe("waiting");

    // Simulate switching credentials on disk while waiting for resetAt.
    activeCred = "sha256:acct-switched";

    await sleep(140);
    expect(resumedCalls).toHaveLength(0);
    expect(reactor.getState("sess-bind")?.recovery).toBeNull();
    expect(reasons.some((r) => r.includes("changed"))).toBe(true);
  });
});

describe("Desktop server rate-limit auto-recovery integration (P11-7)", () => {
  const servers: DesktopServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeCredDir(token: string): string {
    const dir = mkdtempSync(join(tmpdir(), "zc-p11-7-cred-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      "utf8",
    );
    return dir;
  }

  it("automatically resumes a rate-limited turn after resetAt over loopback WS", async () => {
    const credDir = makeCredDir("tok-alpha-111");
    const adapter = new ControllableMockAdapter();
    const registry = new ProviderRegistry({ adapters: [adapter] });
    const usageRegistry = new ProviderUsageRegistry({
      fetchers: [new ClaudeUsageFetcher()],
      accounts: [{ provider: "claudeAgent", instanceId: "work", configDir: credDir }],
    });

    const server = await createDesktopServer({
      token: TEST_TOKEN,
      allowedOrigins: TEST_ORIGIN,
      registry,
      usageRegistry,
      recoveryResumeBufferMs: 0,
    });
    servers.push(server);

    const { ws, waitFor } = await openDesktopWs(server.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-1",
          cwd: "/repo",
          providerInstanceId: "work",
          selection: CLAUDE_SELECTION,
        }),
      );
      const startedAck = await waitFor((m) => m.type === "session.ack" && m.id === "start-1");
      if (startedAck.type !== "session.ack") throw new Error("Expected session.ack");
      const sessionId = startedAck.sessionId;

      const resetAt = new Date(Date.now() + 140).toISOString();
      // Turn 1 fails with a rate-limit resetAt; Turn 2 (auto-resumed) succeeds.
      adapter.queueTurnBehavior(({ sessionId: sid, turnId, emit, setIdle }) => {
        setTimeout(() => {
          setIdle();
          emit({
            type: "turn.failed",
            sessionId: sid,
            turnId,
            code: "RATE_LIMIT",
            message: "5-hour usage limit reached",
            resetAt,
            timestamp: new Date().toISOString(),
          });
        }, 15);
      });
      adapter.queueTurnBehavior(({ sessionId: sid, turnId, emit, setIdle }) => {
        setTimeout(() => {
          setIdle();
          emit({
            type: "turn.completed",
            sessionId: sid,
            turnId,
            outputText: "Resumed and finished the hero section.",
            timestamp: new Date().toISOString(),
          });
        }, 15);
      });

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-1",
          sessionId,
          prompt: "Create hero section",
        }),
      );

      // 1. Recovery arms in "waiting" state with bindingKey, recoveryIdentity, and policyEpoch.
      const waitingMsg = await waitFor(
        (m) => m.type === "recovery.state" && m.recovery?.state === "waiting",
      );
      if (waitingMsg.type !== "recovery.state") throw new Error("Expected recovery.state");
      expect(waitingMsg.recovery?.providerInstanceId).toBe("work");
      expect(waitingMsg.recovery?.resetAt).toBe(resetAt);
      expect(waitingMsg.recovery?.bindingKey).toMatch(/^sha256:/);
      expect(waitingMsg.recovery?.recoveryIdentity).toMatch(/^recid:/);
      expect(waitingMsg.recovery?.policyEpoch).toBe(0);

      // 2. After resetAt, reactor transitions to "resuming" and dispatches the continuation turn.
      const resumingMsg = await waitFor(
        (m) => m.type === "recovery.state" && m.recovery?.state === "resuming",
      );
      expect(resumingMsg.type).toBe("recovery.state");

      // 3. Resumed turn completes and recovery clears cleanly.
      const completed = await waitFor(
        (m) => m.type === "provider.event" && m.event.type === "turn.completed",
      );
      expect(completed.type).toBe("provider.event");
      expect(adapter.sentTurns).toHaveLength(2);
      expect(adapter.sentTurns[1]?.prompt).toContain("Continue");

      const cleared = await waitFor((m) => m.type === "recovery.state" && m.recovery === null);
      expect(cleared.type).toBe("recovery.state");
    } finally {
      ws.close();
    }
  });

  it("enforces the Stop cancellation fence over WS so a stopped turn never arms or resumes", async () => {
    const credDir = makeCredDir("tok-stop-222");
    const adapter = new ControllableMockAdapter();
    const registry = new ProviderRegistry({ adapters: [adapter] });
    const usageRegistry = new ProviderUsageRegistry({
      fetchers: [new ClaudeUsageFetcher()],
      accounts: [{ provider: "claudeAgent", instanceId: "work", configDir: credDir }],
    });

    const server = await createDesktopServer({
      token: TEST_TOKEN,
      allowedOrigins: TEST_ORIGIN,
      registry,
      usageRegistry,
      recoveryResumeBufferMs: 0,
    });
    servers.push(server);

    const { ws, waitFor } = await openDesktopWs(server.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-stop",
          cwd: "/repo",
          providerInstanceId: "work",
          selection: CLAUDE_SELECTION,
        }),
      );
      const startedAck = await waitFor((m) => m.type === "session.ack" && m.id === "start-stop");
      if (startedAck.type !== "session.ack") throw new Error("Expected session.ack");
      const sessionId = startedAck.sessionId;

      let activeTurnId = "";
      adapter.queueTurnBehavior(({ turnId }) => {
        activeTurnId = turnId;
        // Stay running until interrupted; we will emit a late turn.failed with resetAt afterward.
      });

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "send-stop",
          sessionId,
          prompt: "Long running task",
        }),
      );
      await waitFor((m) => m.type === "session.ack" && m.id === "send-stop");
      expect(activeTurnId).toBeTruthy();

      // User clicks Stop.
      ws.send(
        JSON.stringify({
          type: "session.interrupt",
          id: "int-1",
          sessionId,
          turnId: activeTurnId,
        }),
      );
      await waitFor((m) => m.type === "session.ack" && m.id === "int-1");

      // Late terminal failure with resetAt arrives from the interrupted subprocess.
      const resetAt = new Date(Date.now() + 60).toISOString();
      adapter.emit({
        type: "turn.failed",
        sessionId,
        turnId: activeTurnId,
        code: "RATE_LIMIT",
        message: "Rate limit hit while shutting down",
        resetAt,
        timestamp: new Date().toISOString(),
      });

      await sleep(120);

      // Verify via authenticated HTTP route that the cancellation fence held and no resume ran.
      const res = await fetch(
        `${server.httpUrl}/sessions/${encodeURIComponent(sessionId)}/recovery`,
        {
          headers: { authorization: `Bearer ${TEST_TOKEN}`, origin: TEST_ORIGIN },
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as RecoveryStateUpdate;
      expect(body.recovery).toBeNull();
      expect(body.fields.usageLimitRecoveryCancelledTurnId).toBe(activeTurnId);
      expect(adapter.sentTurns).toHaveLength(1);
    } finally {
      ws.close();
    }
  });

  it("refuses to auto-resume when account credentials change on disk or policyEpoch bumps", async () => {
    const credDir = makeCredDir("tok-original-333");
    const adapter = new ControllableMockAdapter();
    const registry = new ProviderRegistry({ adapters: [adapter] });
    const usageRegistry = new ProviderUsageRegistry({
      fetchers: [new ClaudeUsageFetcher()],
      accounts: [{ provider: "claudeAgent", instanceId: "work", configDir: credDir }],
    });

    const server = await createDesktopServer({
      token: TEST_TOKEN,
      allowedOrigins: TEST_ORIGIN,
      registry,
      usageRegistry,
      recoveryResumeBufferMs: 0,
    });
    servers.push(server);

    const { ws, waitFor } = await openDesktopWs(server.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-cred",
          cwd: "/repo",
          providerInstanceId: "work",
          selection: CLAUDE_SELECTION,
        }),
      );
      const startedAck = await waitFor((m) => m.type === "session.ack" && m.id === "start-cred");
      if (startedAck.type !== "session.ack") throw new Error("Expected session.ack");
      const sessionId = startedAck.sessionId;

      // Case A: Credential file changes on disk while waiting for resetAt -> bindingKey mismatch.
      const resetAtA = new Date(Date.now() + 160).toISOString();
      adapter.queueTurnBehavior(({ sessionId: sid, turnId, emit, setIdle }) => {
        setTimeout(() => {
          setIdle();
          emit({
            type: "turn.failed",
            sessionId: sid,
            turnId,
            code: "RATE_LIMIT",
            message: "Rate limit hit (account A)",
            resetAt: resetAtA,
            timestamp: new Date().toISOString(),
          });
        }, 15);
      });

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "send-cred-a",
          sessionId,
          prompt: "Generate pricing table",
        }),
      );

      await waitFor((m) => m.type === "recovery.state" && m.recovery?.state === "waiting");

      // Swap credentials on disk before resetAt fires.
      writeFileSync(
        join(credDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "tok-switched-444" } }),
        "utf8",
      );

      const refusedA = await waitFor(
        (m) => m.type === "recovery.state" && m.recovery === null && Boolean(m.reason),
      );
      if (refusedA.type !== "recovery.state") throw new Error("Expected recovery.state");
      expect(refusedA.reason).toContain("changed");
      expect(adapter.sentTurns).toHaveLength(1);

      // Case B: Switching configured accounts bumps policyEpoch -> refuses to resume.
      const resetAtB = new Date(Date.now() + 160).toISOString();
      adapter.queueTurnBehavior(({ sessionId: sid, turnId, emit, setIdle }) => {
        setTimeout(() => {
          setIdle();
          emit({
            type: "turn.failed",
            sessionId: sid,
            turnId,
            code: "RATE_LIMIT",
            message: "Rate limit hit (account B)",
            resetAt: resetAtB,
            timestamp: new Date().toISOString(),
          });
        }, 15);
      });

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "send-cred-b",
          sessionId,
          prompt: "Generate FAQ",
        }),
      );

      const waitingB = await waitFor(
        (m) =>
          m.type === "recovery.state" &&
          m.recovery?.state === "waiting" &&
          m.recovery.resetAt === resetAtB,
      );
      expect(waitingB.type).toBe("recovery.state");

      // Account list updated in desktop runtime -> bumps policyEpoch immediately.
      usageRegistry.setAccounts([
        { provider: "claudeAgent", instanceId: "work", configDir: credDir },
        { provider: "claudeAgent", instanceId: "personal", configDir: credDir },
      ]);

      await sleep(220);
      expect(adapter.sentTurns).toHaveLength(2);
      expect(server.recoveryReactor.getState(sessionId)?.recovery).toBeNull();
    } finally {
      ws.close();
    }
  });

  it("cancels an armed countdown via recovery.cancel WS message and never resumes", async () => {
    const credDir = makeCredDir("tok-cancel-555");
    const adapter = new ControllableMockAdapter();
    const registry = new ProviderRegistry({ adapters: [adapter] });
    const usageRegistry = new ProviderUsageRegistry({
      fetchers: [new ClaudeUsageFetcher()],
      accounts: [{ provider: "claudeAgent", instanceId: "work", configDir: credDir }],
    });

    const server = await createDesktopServer({
      token: TEST_TOKEN,
      allowedOrigins: TEST_ORIGIN,
      registry,
      usageRegistry,
      recoveryResumeBufferMs: 0,
    });
    servers.push(server);

    const { ws, waitFor } = await openDesktopWs(server.wsUrl);
    try {
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-cancel",
          cwd: "/repo",
          providerInstanceId: "work",
          selection: CLAUDE_SELECTION,
        }),
      );
      const startedAck = await waitFor((m) => m.type === "session.ack" && m.id === "start-cancel");
      if (startedAck.type !== "session.ack") throw new Error("Expected session.ack");
      const sessionId = startedAck.sessionId;

      const resetAt = new Date(Date.now() + 180).toISOString();
      adapter.queueTurnBehavior(({ sessionId: sid, turnId, emit, setIdle }) => {
        setTimeout(() => {
          setIdle();
          emit({
            type: "turn.failed",
            sessionId: sid,
            turnId,
            code: "RATE_LIMIT",
            message: "Rate limit hit",
            resetAt,
            timestamp: new Date().toISOString(),
          });
        }, 15);
      });

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "send-cancel",
          sessionId,
          prompt: "Add testimonials",
        }),
      );

      const waiting = await waitFor(
        (m) => m.type === "recovery.state" && m.recovery?.state === "waiting",
      );
      if (waiting.type !== "recovery.state" || !waiting.recovery) {
        throw new Error("Expected waiting recovery");
      }

      ws.send(
        JSON.stringify({
          type: "recovery.cancel",
          id: "cancel-1",
          sessionId,
          recoveryId: waiting.recovery.id,
        }),
      );
      await waitFor((m) => m.type === "session.ack" && m.id === "cancel-1");
      const cancelled = await waitFor((m) => m.type === "recovery.state" && m.recovery === null);
      if (cancelled.type !== "recovery.state") throw new Error("Expected recovery.state");
      expect(cancelled.fields.usageLimitRecoveryCancelledTurnId).toBe(waiting.recovery.turnId);

      await sleep(220);
      expect(adapter.sentTurns).toHaveLength(1);
    } finally {
      ws.close();
    }
  });
});
