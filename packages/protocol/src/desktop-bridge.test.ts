import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_CATALOG } from "./agent-models.ts";
import {
  DESKTOP_BRIDGE_VERSION,
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_WS_PROTOCOL,
  desktopBridgeInfoSchema,
  desktopHealthResponseSchema,
  desktopMcpConnectRequestSchema,
  desktopMcpConnectResponseSchema,
  desktopMcpDisconnectRequestSchema,
  desktopMcpStatusSchema,
  desktopProvidersSnapshotSchema,
  desktopServerReadySchema,
  desktopWsClientMessageSchema,
  desktopWsServerMessageSchema,
  parseDesktopWsSubprotocolToken,
  providerRuntimeEventSchema,
  providerSessionSummarySchema,
  ZEROCANVAS_MCP_SERVER_NAME,
} from "./desktop-bridge.ts";

const VALID_TOKEN = "a".repeat(43);

describe("desktop bridge protocol schemas", () => {
  it("accepts strictly loopback bridge info and rejects non-loopback hosts", () => {
    const ok = desktopBridgeInfoSchema.safeParse({
      version: DESKTOP_BRIDGE_VERSION,
      httpUrl: "http://127.0.0.1:45123",
      wsUrl: "ws://127.0.0.1:45123/ws",
      token: VALID_TOKEN,
      appOrigin: "https://app.zerocanvas.app",
    });
    expect(ok.success).toBe(true);

    expect(
      desktopBridgeInfoSchema.safeParse({
        version: DESKTOP_BRIDGE_VERSION,
        httpUrl: "http://0.0.0.0:45123",
        wsUrl: "ws://127.0.0.1:45123/ws",
        token: VALID_TOKEN,
        appOrigin: "https://app.zerocanvas.app",
      }).success,
    ).toBe(false);

    expect(
      desktopBridgeInfoSchema.safeParse({
        version: DESKTOP_BRIDGE_VERSION,
        httpUrl: "http://127.0.0.1:45123",
        wsUrl: "ws://localhost:45123/ws",
        token: VALID_TOKEN,
        appOrigin: "https://app.zerocanvas.app",
      }).success,
    ).toBe(false);

    expect(
      desktopBridgeInfoSchema.safeParse({
        version: DESKTOP_BRIDGE_VERSION,
        httpUrl: "http://127.0.0.1:45123",
        wsUrl: "ws://127.0.0.1:45123/ws",
        token: "too-short",
        appOrigin: "https://app.zerocanvas.app",
      }).success,
    ).toBe(false);

    expect(
      desktopBridgeInfoSchema.safeParse({
        version: DESKTOP_BRIDGE_VERSION,
        httpUrl: "http://127.0.0.1:45123",
        wsUrl: "ws://127.0.0.1:45123/ws",
        token: VALID_TOKEN,
        appOrigin: "https://app.zerocanvas.app/path",
      }).success,
    ).toBe(false);
  });

  it("validates server ready, health, and WS message schemas", () => {
    expect(
      desktopServerReadySchema.safeParse({
        type: "ready",
        host: DESKTOP_LOOPBACK_HOST,
        port: 51234,
        httpUrl: "http://127.0.0.1:51234",
        wsUrl: "ws://127.0.0.1:51234/ws",
      }).success,
    ).toBe(true);

    expect(
      desktopHealthResponseSchema.safeParse({
        ok: true,
        version: 1,
        pid: 1234,
        startedAt: "2026-12-12T16:00:00.000Z",
      }).success,
    ).toBe(true);

    expect(desktopWsClientMessageSchema.safeParse({ type: "ping", id: "1" }).success).toBe(true);
    expect(desktopWsClientMessageSchema.safeParse({ type: "ping", id: "" }).success).toBe(false);
    expect(
      desktopWsServerMessageSchema.safeParse({
        type: "pong",
        id: "1",
        serverTime: "2026-12-12T16:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  it("parses WebSocket subprotocol bearer tokens strictly", () => {
    expect(parseDesktopWsSubprotocolToken(`${DESKTOP_WS_PROTOCOL}, ${VALID_TOKEN}`)).toBe(
      VALID_TOKEN,
    );
    expect(parseDesktopWsSubprotocolToken(undefined)).toBeNull();
    expect(parseDesktopWsSubprotocolToken(DESKTOP_WS_PROTOCOL)).toBeNull();
    expect(parseDesktopWsSubprotocolToken(`other.v1, ${VALID_TOKEN}`)).toBeNull();
    expect(parseDesktopWsSubprotocolToken(`${DESKTOP_WS_PROTOCOL}, short`)).toBeNull();
    expect(
      parseDesktopWsSubprotocolToken(`${DESKTOP_WS_PROTOCOL}, ${VALID_TOKEN}, extra`),
    ).toBeNull();
  });

  it("validates provider runtime events, session summaries, and provider snapshots", () => {
    const now = "2026-12-12T16:00:00.000Z";
    expect(
      providerSessionSummarySchema.safeParse({
        sessionId: "sess-1",
        provider: "claudeAgent",
        cwd: "/tmp/project",
        model: "claude-sonnet-5",
        status: "running",
        activeTurnId: "turn-1",
        createdAt: now,
        updatedAt: now,
      }).success,
    ).toBe(true);

    expect(
      providerRuntimeEventSchema.safeParse({
        type: "turn.delta",
        sessionId: "sess-1",
        turnId: "turn-1",
        text: "Hello",
        channel: "assistant",
        timestamp: now,
      }).success,
    ).toBe(true);

    expect(
      providerRuntimeEventSchema.safeParse({
        type: "queue.overflow",
        sessionId: "sess-1",
        droppedCount: 4,
        timestamp: now,
      }).success,
    ).toBe(true);

    expect(
      desktopProvidersSnapshotSchema.safeParse({
        providers: [
          {
            provider: "claudeAgent",
            installed: true,
            authenticated: true,
            version: "2.1.0",
            binaryPath: "/usr/local/bin/claude",
          },
        ],
        catalog: {
          claudeAgent: [...DEFAULT_MODEL_CATALOG.claudeAgent],
        },
        capabilities: {
          claudeAgent: {
            supportsModelSwitch: true,
            supportsTurnSteer: false,
            supportsRuntimeModelDiscovery: true,
            supportsSkills: true,
            supportsSlashCommands: true,
            supportsUsagePolling: true,
          },
        },
        refreshedAt: now,
      }).success,
    ).toBe(true);

    expect(
      desktopWsClientMessageSchema.safeParse({
        type: "session.start",
        id: "req-1",
        cwd: "/tmp/project",
        projectId: "proj_123",
        mcpTransport: "stdio",
        selection: {
          provider: "codex",
          model: "gpt-6-astra",
          options: { reasoningEffort: "high" },
        },
      }).success,
    ).toBe(true);
  });

  it("validates desktop MCP status, connect, disconnect, and WS status schemas", () => {
    const now = "2026-12-12T16:00:00.000Z";
    expect(ZEROCANVAS_MCP_SERVER_NAME).toBe("zerocanvas");

    const status = {
      connected: true,
      projectId: "proj_abc123",
      mcpUrl: "https://mcp.zerocanvas.app",
      clientName: "Claude Code" as const,
      scopes: ["read", "write"] as const,
      expiresAt: now,
    };
    expect(desktopMcpStatusSchema.safeParse(status).success).toBe(true);
    expect(
      desktopMcpStatusSchema.safeParse({
        ...status,
        projectId: "../bad-id",
      }).success,
    ).toBe(false);

    expect(
      desktopMcpConnectRequestSchema.safeParse({
        projectId: "proj_abc123",
        mcpUrl: "https://mcp.zerocanvas.app",
        provider: "claudeAgent",
      }).success,
    ).toBe(true);
    expect(
      desktopMcpConnectRequestSchema.safeParse({
        projectId: "proj_abc123",
        mcpUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);

    expect(
      desktopMcpConnectResponseSchema.safeParse({
        status: "needs_consent",
        authUrl: "https://mcp.zerocanvas.app/authorize?client_id=abc",
        state: "s".repeat(32),
        mcpStatus: { connected: false, projectId: "proj_abc123", scopes: [] },
      }).success,
    ).toBe(true);

    expect(desktopMcpDisconnectRequestSchema.safeParse({ projectId: "proj_abc123" }).success).toBe(
      true,
    );
    expect(
      desktopWsServerMessageSchema.safeParse({
        type: "mcp.status",
        status,
      }).success,
    ).toBe(true);

    expect(
      desktopWsClientMessageSchema.safeParse({
        type: "recovery.cancel",
        id: "cancel-1",
        sessionId: "sess-1",
        recoveryId: "rec-1",
      }).success,
    ).toBe(true);

    expect(
      desktopWsServerMessageSchema.safeParse({
        type: "recovery.state",
        sessionId: "sess-1",
        recovery: {
          id: "rec-1",
          turnId: "turn-1",
          resetAt: now,
          autoResume: true,
          state: "waiting",
          provider: "claudeAgent",
          providerInstanceId: "work",
          model: "claude-sonnet-5",
          bindingKey: "sha256:abc123",
          recoveryIdentity: "recid:def456",
          policyEpoch: 2,
        },
        fields: {
          usageLimitRecoverySource: {
            admissionSequence: 1,
            turnId: "turn-1",
            bindingKey: "sha256:abc123",
            recoveryIdentity: "recid:def456",
            policyEpoch: 2,
          },
          usageLimitRecovery: null,
          usageLimitRecoveryCancelledTurnId: null,
          usageLimitRecoveryCancelledAt: null,
          usageLimitRecoveryLastResetAt: now,
        },
      }).success,
    ).toBe(true);
  });
});
