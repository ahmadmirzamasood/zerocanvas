"use client";

/**
 * Connects `ProjectEditor` to the ZeroCanvas Desktop loopback runtime when running inside
 * Electron (`window.zerocanvasDesktop`, P11-3/P11-5). Returns `undefined` in hosted web mode so
 * the editor's Agents panel stays unchanged on the web.
 */
import {
  type AgentActivity,
  type AgentApproval,
  type DesktopAgentHost,
  nextAgentActivity,
} from "@zerocanvas/editor";
import {
  type AgentApprovalDecision,
  type AgentModelSelection,
  DEFAULT_MODEL_CATALOG,
  DESKTOP_WS_PROTOCOL,
  type DesktopBridgeInfo,
  type DesktopMcpStatus,
  type DesktopProvidersSnapshot,
  desktopMcpStatusSchema,
  desktopProvidersSnapshotSchema,
  desktopUsageResponseSchema,
  desktopWsServerMessageSchema,
  type ModelCatalogEntry,
  type ProviderDetectionStatus,
  type ProviderUsageSnapshot,
  type UsageLimitRecovery,
} from "@zerocanvas/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  connectDesktopProject,
  type DesktopAccessResult,
  shouldConnectOnOpen,
} from "./desktop-agent-access";
import { selectReadyAgent } from "./desktop-agent-selection";

type DesktopPreloadWindow = Window & {
  zerocanvasDesktop?: {
    version: number;
    getRuntimeConfig: () => Promise<DesktopBridgeInfo>;
  };
};

const DEFAULT_SELECTION: AgentModelSelection = {
  provider: "claudeAgent",
  model: DEFAULT_MODEL_CATALOG.claudeAgent[0]?.slug ?? "claude-sonnet-5",
  options: { effort: "high" },
};

/** Requests from an earlier turn can no longer be answered. */
const TURN_BOUNDARIES: ReadonlySet<string> = new Set([
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
]);

export function useDesktopAgentHost(
  projectId: string,
  mcpUrl: string | null,
): DesktopAgentHost | undefined {
  const [bridge, setBridge] = useState<DesktopBridgeInfo | null>(null);
  const [providers, setProviders] = useState<readonly ProviderDetectionStatus[]>([]);
  const [catalog, setCatalog] = useState<
    Readonly<Partial<Record<AgentModelSelection["provider"], readonly ModelCatalogEntry[]>>>
  >({});
  const [selection, setSelection] = useState<AgentModelSelection>(DEFAULT_SELECTION);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [usageSnapshots, setUsageSnapshots] = useState<readonly ProviderUsageSnapshot[]>([]);
  const [usageLimitRecovery, setUsageLimitRecovery] = useState<UsageLimitRecovery | null>(null);
  const [mcpStatus, setMcpStatus] = useState<DesktopMcpStatus | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [awaitingAccess, setAwaitingAccess] = useState(false);
  const [running, setRunning] = useState(false);
  const [activity, setActivity] = useState<AgentActivity | null>(null);
  const [approvals, setApprovals] = useState<readonly AgentApproval[]>([]);
  const [outputText, setOutputText] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionProviderRef = useRef<AgentModelSelection["provider"] | null>(null);
  /** Sent as soon as the session starts. */
  const pendingPromptRef = useRef<string | null>(null);
  /** Sent as soon as the user approves access to this project. */
  const accessPromptRef = useRef<string | null>(null);
  /** The message on its way to the agent, until its turn starts. */
  const sendingRef = useRef<{ prompt: string; reconnected: boolean } | null>(null);
  const [unsentPrompt, setUnsentPrompt] = useState<{ text: string } | null>(null);
  /** The latest status before React renders it: an error can follow in the next message. */
  const mcpStatusRef = useRef<DesktopMcpStatus | null>(null);
  const connectingRef = useRef<{ projectId: string; result: Promise<DesktopAccessResult> } | null>(
    null,
  );
  const selectionRef = useRef<AgentModelSelection>(selection);
  selectionRef.current = selection;
  const reqCounterRef = useRef(0);

  const nextId = useCallback((prefix: string) => {
    reqCounterRef.current += 1;
    return `${prefix}-${reqCounterRef.current}`;
  }, []);

  const updateMcpStatus = useCallback((status: DesktopMcpStatus) => {
    mcpStatusRef.current = status;
    setMcpStatus(status);
  }, []);

  /** Puts a message that didn't reach the agent back into the box. */
  const returnPrompt = useCallback(() => {
    const sending = sendingRef.current;
    sendingRef.current = null;
    if (sending) setUnsentPrompt({ text: sending.prompt });
  }, []);

  const startSession = useCallback(
    (ws: WebSocket, prompt: string) => {
      const previous = sessionIdRef.current;
      if (previous) {
        ws.send(JSON.stringify({ type: "session.stop", id: nextId("end"), sessionId: previous }));
        sessionIdRef.current = null;
      }
      sessionProviderRef.current = selectionRef.current.provider;
      pendingPromptRef.current = prompt;
      ws.send(
        JSON.stringify({
          type: "session.start",
          id: nextId("start"),
          cwd: ".",
          projectId,
          selection: selectionRef.current,
        }),
      );
    },
    [nextId, projectId],
  );

  /** Continues the open session, or starts one if the agent changed or none is open. */
  const deliverPrompt = useCallback(
    (ws: WebSocket, prompt: string) => {
      const { current: sessionId } = sessionIdRef;
      if (!sessionId || sessionProviderRef.current !== selectionRef.current.provider) {
        startSession(ws, prompt);
        return;
      }
      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: nextId("turn"),
          sessionId,
          prompt,
          selection: selectionRef.current,
        }),
      );
    },
    [nextId, startSession],
  );

  /** Connects this project; callers that overlap share one attempt. */
  const connectMcp = useCallback((): Promise<DesktopAccessResult> => {
    if (!bridge || !mcpUrl) {
      return Promise.resolve({
        outcome: "failed",
        message: "ZeroCanvas MCP URL is not configured on this server.",
      });
    }
    const running = connectingRef.current;
    if (running?.projectId === projectId) return running.result;
    const { provider } = selectionRef.current;
    const result = connectDesktopProject({ bridge, mcpUrl, projectId, provider })
      .then((access) => {
        const current = connectingRef.current?.result === result;
        if (current && access.outcome !== "failed") updateMcpStatus(access.mcpStatus);
        return access;
      })
      .finally(() => {
        if (connectingRef.current?.result === result) connectingRef.current = null;
      });
    connectingRef.current = { projectId, result };
    return result;
  }, [bridge, mcpUrl, projectId, updateMcpStatus]);

  /** For an attempt the user is waiting for: opens the approval page or says what went wrong. */
  const followUp = useCallback((access: DesktopAccessResult) => {
    if (access.outcome === "failed") setMcpError(access.message);
    if (access.outcome === "page") {
      setAwaitingAccess(true);
      window.open(access.authUrl, "_blank", "noopener,noreferrer");
    }
  }, []);

  /** Connects the project, then sends the message; a message that can't be sent is returned. */
  const connectAndDeliver = useCallback(
    async (ws: WebSocket, prompt: string) => {
      accessPromptRef.current = prompt;
      const access = await connectMcp();
      // The status event may have sent it already, or the user stopped or left.
      if (accessPromptRef.current !== prompt) return;
      followUp(access);
      if (access.outcome === "page") return;
      accessPromptRef.current = null;
      if (access.outcome === "connected") {
        deliverPrompt(ws, prompt);
        return;
      }
      setRunning(false);
      returnPrompt();
    },
    [connectMcp, deliverPrompt, followUp, returnPrompt],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const preload = (window as DesktopPreloadWindow).zerocanvasDesktop;
    if (!preload) return;
    let cancelled = false;
    void preload
      .getRuntimeConfig()
      .then((info) => {
        if (!cancelled) setBridge(info);
      })
      .catch(() => {
        if (!cancelled) setBridge(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let stopped = false;

    const authHeaders = { authorization: `Bearer ${bridge.token}` };

    void fetch(`${bridge.httpUrl}/providers`, { headers: authHeaders })
      .then(async (res) => {
        if (!res.ok || stopped) return;
        const parsed = desktopProvidersSnapshotSchema.safeParse(await res.json());
        if (parsed.success && !stopped) {
          setProviders(parsed.data.providers);
          setCatalog(parsed.data.catalog);
          setSelection((prev) =>
            selectReadyAgent(prev, parsed.data.providers, parsed.data.catalog),
          );
        }
      })
      .catch(() => {});

    void fetch(`${bridge.httpUrl}/mcp/status?projectId=${encodeURIComponent(projectId)}`, {
      headers: authHeaders,
    })
      .then(async (res) => {
        if (!res.ok || stopped) return;
        const parsed = desktopMcpStatusSchema.safeParse(await res.json());
        if (parsed.success && !stopped) {
          updateMcpStatus(parsed.data);
        }
      })
      .catch(() => {});

    void fetch(`${bridge.httpUrl}/usage`, { headers: authHeaders })
      .then(async (res) => {
        if (!res.ok || stopped) return;
        const parsed = desktopUsageResponseSchema.safeParse(await res.json());
        if (parsed.success && !stopped) {
          setUsageSnapshots(parsed.data.snapshots);
        }
      })
      .catch(() => {});

    const ws = new WebSocket(bridge.wsUrl, [DESKTOP_WS_PROTOCOL, bridge.token]);
    wsRef.current = ws;

    ws.addEventListener("message", (event) => {
      if (stopped || typeof event.data !== "string") return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = desktopWsServerMessageSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "providers.snapshot") {
        const snap: DesktopProvidersSnapshot = msg.snapshot;
        setProviders(snap.providers);
        setCatalog(snap.catalog);
        setSelection((prev) => selectReadyAgent(prev, snap.providers, snap.catalog));
        return;
      }

      if (msg.type === "mcp.status" && msg.status.projectId === projectId) {
        updateMcpStatus(msg.status);
        if (msg.status.connected) {
          setMcpError(null);
          setAwaitingAccess(false);
          const prompt = accessPromptRef.current;
          accessPromptRef.current = null;
          if (prompt) {
            setRunning(true);
            deliverPrompt(ws, prompt);
          }
        }
        return;
      }

      if (msg.type === "usage.snapshot") {
        setUsageSnapshots(msg.snapshots);
        return;
      }

      if (msg.type === "recovery.state") {
        if (!sessionIdRef.current || msg.sessionId === sessionIdRef.current) {
          setUsageLimitRecovery(msg.recovery);
          if (msg.recovery?.state === "waiting") {
            setRunning(false);
            setMcpError(null);
          } else if (msg.recovery?.state === "resuming") {
            setRunning(true);
            setMcpError(null);
          } else if (!msg.recovery && msg.reason) {
            setRunning(false);
            setMcpError(msg.reason);
          }
        }
        return;
      }

      if (msg.type === "session.ack" && msg.id.startsWith("start-")) {
        sessionIdRef.current = msg.sessionId;
        const queuedPrompt = pendingPromptRef.current;
        if (queuedPrompt && ws.readyState === WebSocket.OPEN) {
          pendingPromptRef.current = null;
          ws.send(
            JSON.stringify({
              type: "session.send_turn",
              id: nextId("turn"),
              sessionId: msg.sessionId,
              prompt: queuedPrompt,
              selection: selectionRef.current,
            }),
          );
        }
        return;
      }

      if (msg.type === "provider.event") {
        const ev = msg.event;
        const now = Date.now();
        setActivity((prev) => nextAgentActivity(prev, ev, now));
        if (ev.type === "turn.approval_requested") {
          const { requestId, title, detail, canAlwaysAllow = false } = ev;
          setApprovals((prev) => [...prev, { requestId, title, detail, canAlwaysAllow }]);
        } else if (TURN_BOUNDARIES.has(ev.type)) {
          setApprovals([]);
        }
        if (ev.type === "turn.started") {
          sendingRef.current = null;
          setRunning(true);
          setOutputText("");
          setMcpError(null);
        } else if (ev.type === "turn.delta" && ev.channel !== "thinking") {
          setOutputText((prev) => prev + ev.text);
        } else if (ev.type === "turn.completed") {
          setRunning(false);
          if (ev.outputText) setOutputText(ev.outputText);
        } else if (ev.type === "turn.failed") {
          setRunning(false);
          if (!ev.resetAt) {
            setMcpError(ev.message);
          }
        } else if (ev.type === "turn.interrupted") {
          setRunning(false);
        }
        return;
      }

      if (msg.type === "error") {
        setActivity(null);
        setApprovals([]);
        pendingPromptRef.current = null;
        // The saved access may be impossible to renew while a new connection works. Try that once,
        // unless the user ended the access.
        const sending = sendingRef.current;
        const accessEnded = msg.code === "MCP_NOT_CONNECTED" && !mcpStatusRef.current?.disconnected;
        if (sending && !sending.reconnected && accessEnded) {
          sending.reconnected = true;
          void connectAndDeliver(ws, sending.prompt);
          return;
        }
        returnPrompt();
        setRunning(false);
        setMcpError(msg.message);
      }
    });

    return () => {
      stopped = true;
      sessionIdRef.current = null;
      sessionProviderRef.current = null;
      pendingPromptRef.current = null;
      accessPromptRef.current = null;
      sendingRef.current = null;
      setAwaitingAccess(false);
      setActivity(null);
      setApprovals([]);
      setUsageLimitRecovery(null);
      wsRef.current = null;
      ws.close();
    };
  }, [bridge, projectId, nextId, connectAndDeliver, deliverPrompt, returnPrompt, updateMcpStatus]);

  // Agents are ready as soon as the project opens. If this fails, the first message tries again
  // and shows why. An older app would open a page here, so it waits for the first message too.
  const triedRef = useRef<string | null>(null);
  const connectOnOpen = shouldConnectOnOpen({ mcpStatus, provider: selection.provider, providers });
  useEffect(() => {
    if (!connectOnOpen || !mcpUrl || mcpStatus?.projectId !== projectId) return;
    if (triedRef.current === projectId) return;
    triedRef.current = projectId;
    void connectMcp();
  }, [connectOnOpen, connectMcp, mcpStatus?.projectId, mcpUrl, projectId]);

  const onConnectMcp = useCallback(async () => {
    setMcpError(null);
    followUp(await connectMcp());
  }, [connectMcp, followUp]);

  const onSendPrompt = useCallback(
    async (prompt: string) => {
      sendingRef.current = { prompt, reconnected: false };
      const ws = wsRef.current;
      if (!bridge || !ws || ws.readyState !== WebSocket.OPEN) {
        setMcpError("Desktop runtime connection is offline.");
        returnPrompt();
        return;
      }
      setMcpError(null);
      if (mcpStatus?.disconnected) {
        // The user ended access, so a message alone doesn't bring it back.
        accessPromptRef.current = prompt;
        setMcpError(
          "Your agents are disconnected from this project. Connect to send your message.",
        );
        return;
      }
      setRunning(true);
      if (mcpStatus?.connected) deliverPrompt(ws, prompt);
      else await connectAndDeliver(ws, prompt);
    },
    [bridge, connectAndDeliver, deliverPrompt, mcpStatus, returnPrompt],
  );

  const onCancelRecovery = useCallback(
    (recoveryId: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !sessionIdRef.current) return;
      ws.send(
        JSON.stringify({
          type: "recovery.cancel",
          id: nextId("cancel"),
          sessionId: sessionIdRef.current,
          recoveryId,
        }),
      );
    },
    [nextId],
  );

  const onRespondApproval = useCallback(
    (requestId: string, decision: AgentApprovalDecision) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !sessionIdRef.current) return;
      ws.send(
        JSON.stringify({
          type: "session.respond_approval",
          id: nextId("approval"),
          sessionId: sessionIdRef.current,
          requestId,
          decision,
        }),
      );
      setApprovals((prev) => prev.filter((a) => a.requestId !== requestId));
    },
    [nextId],
  );

  const onStopTurn = useCallback(() => {
    if (accessPromptRef.current) {
      accessPromptRef.current = null;
      setAwaitingAccess(false);
      setRunning(false);
      returnPrompt();
      return;
    }
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionIdRef.current) return;
    ws.send(
      JSON.stringify({
        type: "session.interrupt",
        id: nextId("stop"),
        sessionId: sessionIdRef.current,
      }),
    );
  }, [nextId, returnPrompt]);

  const onRefreshProviders = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "providers.refresh", id: nextId("refresh") }));
    ws.send(JSON.stringify({ type: "usage.refresh", id: nextId("usage"), force: true }));
  }, [nextId]);

  const onToggleFavorite = useCallback((modelKey: string) => {
    setFavorites((prev) =>
      prev.includes(modelKey) ? prev.filter((k) => k !== modelKey) : [...prev, modelKey],
    );
  }, []);

  return useMemo<DesktopAgentHost | undefined>(() => {
    if (!bridge) return undefined;
    return {
      providers,
      catalog,
      selection,
      onSelectionChange: setSelection,
      favorites,
      onToggleFavorite,
      usageSnapshots,
      usageLimitRecovery,
      onCancelRecovery,
      running,
      activity,
      approval: approvals[0] ?? null,
      onRespondApproval,
      mcpStatus,
      awaitingAccess,
      onConnectMcp,
      mcpError,
      outputText,
      onSendPrompt,
      unsentPrompt,
      onStopTurn,
      onRefreshProviders,
    };
  }, [
    bridge,
    providers,
    catalog,
    selection,
    favorites,
    onToggleFavorite,
    usageSnapshots,
    usageLimitRecovery,
    onCancelRecovery,
    running,
    activity,
    approvals,
    onRespondApproval,
    mcpStatus,
    awaitingAccess,
    onConnectMcp,
    mcpError,
    outputText,
    onSendPrompt,
    unsentPrompt,
    onStopTurn,
    onRefreshProviders,
  ]);
}
