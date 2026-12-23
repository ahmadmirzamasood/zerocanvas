/**
 * Desktop shell ↔ local loopback runtime wire protocol (P11-3, `docs/engineering/DESKTOP_AGENTS.md`).
 *
 * `apps/desktop` spawns `apps/desktop-server` bound strictly to `127.0.0.1` on an ephemeral port
 * with a per-launch random bearer token. Browser/Electron renderers authenticate WebSockets via
 * `Sec-WebSocket-Protocol: [DESKTOP_WS_PROTOCOL, token]` (same pattern as `ROOM_PROTOCOL`) so the
 * bearer token never appears in URLs or logs.
 */
import { z } from "zod";
import {
  agentModelSelectionSchema,
  agentProviderSchema,
  modelCatalogEntrySchema,
} from "./agent-models.ts";
import {
  desktopTokenAnalyticsSummarySchema,
  providerDetectionStatusSchema,
  providerInstanceIdSchema,
  providerUsageSnapshotSchema,
  turnTokenUsageSchema,
  usageLimitRecoveryFieldsSchema,
  usageLimitRecoverySchema,
} from "./agent-usage.ts";
import { ALLOWED_MCP_CLIENTS, MCP_SCOPES } from "./mcp.ts";

export const DESKTOP_BRIDGE_VERSION = 1 as const;
export const DESKTOP_LOOPBACK_HOST = "127.0.0.1" as const;
export const DESKTOP_WS_PROTOCOL = "zerocanvas-desktop.v1" as const;
export const DESKTOP_MAX_WS_MESSAGE_BYTES = 1024 * 1024;
export const DESKTOP_IPC_GET_RUNTIME_CONFIG = "zerocanvas:desktop:get-runtime-config" as const;
export const ZEROCANVAS_MCP_SERVER_NAME = "zerocanvas" as const;
export const MCP_INJECTION_TRANSPORTS = ["http", "stdio"] as const;
export const mcpInjectionTransportSchema = z.enum(MCP_INJECTION_TRANSPORTS);
export type McpInjectionTransport = z.infer<typeof mcpInjectionTransportSchema>;

/** Providers that share the common `AcpSessionRuntime` (DESKTOP_AGENTS.md §3.3). */
export const ACP_PROVIDERS = [
  "cursor",
  "devin",
  "antigravity",
  "grok",
  "droid",
  "opencode",
] as const;
export const acpProviderSchema = z.enum(ACP_PROVIDERS);
export type AcpProvider = z.infer<typeof acpProviderSchema>;

export const MCP_CONNECTOR_TRANSPORTS = ["stdio", "http"] as const;
export const mcpConnectorTransportSchema = z.enum(MCP_CONNECTOR_TRANSPORTS);
export type McpConnectorTransport = z.infer<typeof mcpConnectorTransportSchema>;

export const MCP_CONNECTOR_STATUSES = ["disconnected", "connecting", "connected", "error"] as const;
export const mcpConnectorStatusSchema = z.enum(MCP_CONNECTOR_STATUSES);
export type McpConnectorStatus = z.infer<typeof mcpConnectorStatusSchema>;

const loopbackHttpUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      const url = new URL(value);
      return url.protocol === "http:" && url.hostname === DESKTOP_LOOPBACK_HOST;
    },
    { message: `URL must use http://${DESKTOP_LOOPBACK_HOST}` },
  );

const loopbackWsUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      const url = new URL(value);
      return url.protocol === "ws:" && url.hostname === DESKTOP_LOOPBACK_HOST;
    },
    { message: `URL must use ws://${DESKTOP_LOOPBACK_HOST}` },
  );

const httpOrHttpsOriginSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
    },
    { message: "Origin must be a bare http(s) origin without path or query" },
  );

/** Runtime endpoint and per-launch bearer secret exposed to the trusted desktop renderer. */
export const desktopBridgeInfoSchema = z.strictObject({
  version: z.literal(DESKTOP_BRIDGE_VERSION),
  httpUrl: loopbackHttpUrlSchema,
  wsUrl: loopbackWsUrlSchema,
  token: z.string().min(32).max(256),
  appOrigin: httpOrHttpsOriginSchema,
});
export type DesktopBridgeInfo = z.infer<typeof desktopBridgeInfoSchema>;

/** Line emitted on stdout by `apps/desktop-server` once its loopback listener is bound. */
export const desktopServerReadySchema = z.strictObject({
  type: z.literal("ready"),
  host: z.literal(DESKTOP_LOOPBACK_HOST),
  port: z.number().int().min(1).max(65535),
  httpUrl: loopbackHttpUrlSchema,
  wsUrl: loopbackWsUrlSchema,
});
export type DesktopServerReady = z.infer<typeof desktopServerReadySchema>;

/** Response from `GET /health` on the local desktop runtime. */
export const desktopHealthResponseSchema = z.strictObject({
  ok: z.literal(true),
  version: z.literal(DESKTOP_BRIDGE_VERSION),
  pid: z.number().int().positive(),
  startedAt: z.string().datetime(),
});
export type DesktopHealthResponse = z.infer<typeof desktopHealthResponseSchema>;

const isoTimestamp = z.iso.datetime({ offset: true });
const nonEmptyId = z.string().trim().min(1).max(128);

/** The user's answer when a local agent asks before doing something. */
export const agentApprovalDecisionSchema = z.enum(["approve", "approve-always", "deny"]);
export type AgentApprovalDecision = z.infer<typeof agentApprovalDecisionSchema>;
const projectIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const httpOrHttpsUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    },
    { message: "URL must use http:// or https://" },
  );

/** Project-scoped ZeroCanvas MCP OAuth status exposed by `apps/desktop-server` (never tokens). */
export const desktopMcpStatusSchema = z.strictObject({
  connected: z.boolean(),
  projectId: projectIdSchema,
  mcpUrl: httpOrHttpsUrlSchema.optional(),
  clientName: z.enum(ALLOWED_MCP_CLIENTS).optional(),
  scopes: z.array(z.enum(MCP_SCOPES)).max(2),
  expiresAt: isoTimestamp.optional(),
  /** The user ended this project's access, so only they may connect it again (P11-23). */
  disconnected: z.literal(true).optional(),
});
export type DesktopMcpStatus = z.infer<typeof desktopMcpStatusSchema>;

/** Request to start or verify a project-scoped ZeroCanvas MCP OAuth 2.1 connection. */
export const desktopMcpConnectRequestSchema = z.strictObject({
  projectId: projectIdSchema,
  mcpUrl: httpOrHttpsUrlSchema,
  provider: agentProviderSchema.optional(),
  clientName: z.enum(ALLOWED_MCP_CLIENTS).optional(),
  /** The page can approve with its own signed-in session instead of opening the consent page. */
  inApp: z.literal(true).optional(),
});
export type DesktopMcpConnectRequest = z.infer<typeof desktopMcpConnectRequestSchema>;

/** Response from `POST /mcp/oauth/start` on `apps/desktop-server`. */
export const desktopMcpConnectResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("connected"),
    mcpStatus: desktopMcpStatusSchema,
  }),
  z.strictObject({
    status: z.literal("needs_consent"),
    authUrl: httpOrHttpsUrlSchema,
    state: z.string().min(16).max(256),
    mcpStatus: desktopMcpStatusSchema,
  }),
  z.strictObject({
    status: z.literal("needs_approval"),
    state: z.string().min(16).max(256),
    /** The MCP worker's signed consent request, for `POST /api/mcp/desktop-consent`. */
    consentRequest: z.string().min(1).max(4096),
    mcpStatus: desktopMcpStatusSchema,
  }),
]);
export type DesktopMcpConnectResponse = z.infer<typeof desktopMcpConnectResponseSchema>;

/** `POST /api/mcp/desktop-consent` on the web app: approves the open project (P11-23). */
export const desktopConsentRequestSchema = z.strictObject({
  request: z.string().min(1).max(4096),
  projectId: projectIdSchema,
});
export const desktopConsentResponseSchema = z.strictObject({ grant: z.string().min(1).max(8192) });

/** `POST /mcp/oauth/approve` on `apps/desktop-server`: finishes a `needs_approval` start. */
export const desktopMcpApproveRequestSchema = z.strictObject({
  state: z.string().min(16).max(256),
  grant: z.string().min(1).max(8192),
});

/** Request to clear a cached project-scoped ZeroCanvas MCP OAuth grant on desktop. */
export const desktopMcpDisconnectRequestSchema = z.strictObject({
  projectId: projectIdSchema,
});
export type DesktopMcpDisconnectRequest = z.infer<typeof desktopMcpDisconnectRequestSchema>;

/** Outbound connector name; refuses the reserved `zerocanvas` server name. */
export const desktopMcpConnectorNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Connector name may only contain letters, digits, '-' and '_'.")
  .refine((name) => name.toLowerCase() !== ZEROCANVAS_MCP_SERVER_NAME, {
    message: `Connector name "${ZEROCANVAS_MCP_SERVER_NAME}" is reserved for ZeroCanvas MCP.`,
  });

export const desktopMcpConnectorOAuthConfigSchema = z.strictObject({
  authorizationUrl: httpOrHttpsUrlSchema,
  tokenUrl: httpOrHttpsUrlSchema,
  clientId: z.string().trim().min(1).max(256),
  scopes: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
});
export type DesktopMcpConnectorOAuthConfig = z.infer<typeof desktopMcpConnectorOAuthConfigSchema>;

/** Desktop-only outbound MCP connector configuration (stdio or remote HTTP/OAuth). */
export const desktopMcpConnectorConfigSchema = z.discriminatedUnion("transport", [
  z.strictObject({
    id: nonEmptyId,
    name: desktopMcpConnectorNameSchema,
    transport: z.literal("stdio"),
    command: z.string().trim().min(1).max(512),
    args: z.array(z.string().max(1024)).max(64).default([]),
    cwd: z.string().trim().min(1).max(1024).optional(),
    env: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    startupTimeoutMs: z.number().int().min(200).max(60_000).optional(),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    id: nonEmptyId,
    name: desktopMcpConnectorNameSchema,
    transport: z.literal("http"),
    url: httpOrHttpsUrlSchema,
    headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    oauth: desktopMcpConnectorOAuthConfigSchema.optional(),
    startupTimeoutMs: z.number().int().min(200).max(60_000).optional(),
    enabled: z.boolean().default(true),
  }),
]);
export type DesktopMcpConnectorConfig = z.infer<typeof desktopMcpConnectorConfigSchema>;

/** Request payload to register or update a desktop-only outbound MCP connector. */
export const desktopMcpConnectorUpsertRequestSchema = z.discriminatedUnion("transport", [
  z.strictObject({
    id: nonEmptyId.optional(),
    name: desktopMcpConnectorNameSchema,
    transport: z.literal("stdio"),
    command: z.string().trim().min(1).max(512),
    args: z.array(z.string().max(1024)).max(64).default([]),
    cwd: z.string().trim().min(1).max(1024).optional(),
    env: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    startupTimeoutMs: z.number().int().min(200).max(60_000).optional(),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    id: nonEmptyId.optional(),
    name: desktopMcpConnectorNameSchema,
    transport: z.literal("http"),
    url: httpOrHttpsUrlSchema,
    headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    oauth: desktopMcpConnectorOAuthConfigSchema.optional(),
    startupTimeoutMs: z.number().int().min(200).max(60_000).optional(),
    enabled: z.boolean().default(true),
  }),
]);
export type DesktopMcpConnectorUpsertRequest = z.infer<
  typeof desktopMcpConnectorUpsertRequestSchema
>;

/** Sanitized status of a desktop-only outbound MCP connector (never exposes secrets or env). */
export const desktopMcpConnectorStatusSchema = z.strictObject({
  id: nonEmptyId,
  name: desktopMcpConnectorNameSchema,
  transport: mcpConnectorTransportSchema,
  status: mcpConnectorStatusSchema,
  enabled: z.boolean(),
  toolCount: z.number().int().min(0).optional(),
  pid: z.number().int().positive().optional(),
  oauthConnected: z.boolean().optional(),
  connectedAt: isoTimestamp.optional(),
  error: z.string().trim().min(1).max(500).optional(),
});
export type DesktopMcpConnectorStatus = z.infer<typeof desktopMcpConnectorStatusSchema>;

export const desktopMcpConnectorsSnapshotSchema = z.strictObject({
  connectors: z.array(desktopMcpConnectorStatusSchema),
  updatedAt: isoTimestamp,
});
export type DesktopMcpConnectorsSnapshot = z.infer<typeof desktopMcpConnectorsSnapshotSchema>;

/** Explicit capability flags advertised by a local ProviderAdapter (DESKTOP_AGENTS.md §3.2). */
export const providerAdapterCapabilitiesSchema = z.strictObject({
  supportsModelSwitch: z.boolean(),
  supportsTurnSteer: z.boolean(),
  supportsRuntimeModelDiscovery: z.boolean(),
  supportsSkills: z.boolean(),
  supportsSlashCommands: z.boolean(),
  supportsUsagePolling: z.boolean(),
});
export type ProviderAdapterCapabilities = z.infer<typeof providerAdapterCapabilitiesSchema>;

export const PROVIDER_SESSION_STATUSES = [
  "starting",
  "idle",
  "running",
  "stopped",
  "error",
] as const;
export const providerSessionStatusSchema = z.enum(PROVIDER_SESSION_STATUSES);
export type ProviderSessionStatus = z.infer<typeof providerSessionStatusSchema>;

/** Summary of an active or stopped local provider session. */
export const providerSessionSummarySchema = z.strictObject({
  sessionId: nonEmptyId,
  provider: agentProviderSchema,
  cwd: z.string().trim().min(1).max(1024),
  model: z.string().trim().min(1).max(128),
  status: providerSessionStatusSchema,
  activeTurnId: nonEmptyId.optional(),
  projectId: projectIdSchema.optional(),
  mcpInjected: z.boolean().optional(),
  mcpTransport: mcpInjectionTransportSchema.optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type ProviderSessionSummary = z.infer<typeof providerSessionSummarySchema>;

/** Canonical runtime events emitted by ProviderAdapters over the bounded ingress queue. */
export const providerRuntimeEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session.started"),
    sessionId: nonEmptyId,
    provider: agentProviderSchema,
    model: z.string().trim().min(1).max(128),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("session.stopped"),
    sessionId: nonEmptyId,
    provider: agentProviderSchema,
    reason: z.string().trim().min(1).max(500).optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.started"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    provider: agentProviderSchema,
    model: z.string().trim().min(1).max(128),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.delta"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    text: z.string(),
    channel: z.enum(["assistant", "thinking"]).optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.tool"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    toolName: z.string().trim().min(1).max(128),
    status: z.enum(["started", "completed", "failed"]),
    summary: z.string().trim().min(1).max(500).optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.approval_requested"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    requestId: nonEmptyId,
    kind: z.enum(["tool", "command", "question"]),
    title: z.string().trim().min(1).max(240),
    detail: z.string().trim().min(1).max(2000).optional(),
    options: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
    canAlwaysAllow: z.boolean().optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.completed"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    outputText: z.string(),
    usage: turnTokenUsageSchema.optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.failed"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    code: z.string().trim().min(1).max(64),
    message: z.string().trim().min(1).max(1000),
    resetAt: isoTimestamp.optional(),
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("turn.interrupted"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    timestamp: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("queue.overflow"),
    sessionId: nonEmptyId,
    droppedCount: z.number().int().positive(),
    timestamp: isoTimestamp,
  }),
]);
export type ProviderRuntimeEvent = z.infer<typeof providerRuntimeEventSchema>;

/** Snapshot of detected local providers, merged runtime model catalog, and adapter capabilities. */
export const desktopProvidersSnapshotSchema = z.strictObject({
  providers: z.array(providerDetectionStatusSchema),
  catalog: z.partialRecord(agentProviderSchema, z.array(modelCatalogEntrySchema)),
  capabilities: z.partialRecord(agentProviderSchema, providerAdapterCapabilitiesSchema),
  refreshedAt: isoTimestamp,
});
export type DesktopProvidersSnapshot = z.infer<typeof desktopProvidersSnapshotSchema>;

/** Messages sent from the renderer to `apps/desktop-server` over `/ws`. */
export const desktopWsClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ping"),
    id: nonEmptyId,
  }),
  z.strictObject({
    type: z.literal("providers.refresh"),
    id: nonEmptyId,
  }),
  z.strictObject({
    type: z.literal("usage.refresh"),
    id: nonEmptyId,
    provider: agentProviderSchema.optional(),
    instanceId: providerInstanceIdSchema.optional(),
    force: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("session.start"),
    id: nonEmptyId,
    cwd: z.string().trim().min(1).max(1024),
    selection: agentModelSelectionSchema,
    /** Stable local account route; defaults to `"default"` when omitted. */
    providerInstanceId: providerInstanceIdSchema.optional(),
    binaryPath: z.string().trim().min(1).max(512).optional(),
    /** When set, `apps/desktop-server` auto-injects the project-scoped `zerocanvas` MCP server. */
    projectId: projectIdSchema.optional(),
    /** Transport used when injecting `zerocanvas` MCP (`http` bearer or local `stdio` proxy). */
    mcpTransport: mcpInjectionTransportSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("session.send_turn"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
    prompt: z.string().trim().min(1).max(200_000),
    selection: agentModelSelectionSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("session.interrupt"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
    turnId: nonEmptyId.optional(),
  }),
  z.strictObject({
    type: z.literal("session.respond_approval"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
    requestId: nonEmptyId,
    decision: agentApprovalDecisionSchema,
  }),
  z.strictObject({
    type: z.literal("session.stop"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
  }),
  z.strictObject({
    type: z.literal("recovery.cancel"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
    recoveryId: nonEmptyId.optional(),
  }),
]);
export type DesktopWsClientMessage = z.infer<typeof desktopWsClientMessageSchema>;

/** Messages sent from `apps/desktop-server` to the renderer over `/ws`. */
export const desktopWsServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("hello"),
    version: z.literal(DESKTOP_BRIDGE_VERSION),
    serverTime: z.string().datetime(),
  }),
  z.strictObject({
    type: z.literal("pong"),
    id: nonEmptyId,
    serverTime: z.string().datetime(),
  }),
  z.strictObject({
    type: z.literal("providers.snapshot"),
    id: nonEmptyId.optional(),
    snapshot: desktopProvidersSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("session.ack"),
    id: nonEmptyId,
    sessionId: nonEmptyId,
    turnId: nonEmptyId.optional(),
  }),
  z.strictObject({
    type: z.literal("provider.event"),
    event: providerRuntimeEventSchema,
  }),
  z.strictObject({
    type: z.literal("mcp.status"),
    status: desktopMcpStatusSchema,
  }),
  z.strictObject({
    type: z.literal("usage.snapshot"),
    id: nonEmptyId.optional(),
    snapshots: z.array(providerUsageSnapshotSchema),
    analytics: desktopTokenAnalyticsSummarySchema,
    fetchedAt: isoTimestamp,
  }),
  z.strictObject({
    type: z.literal("recovery.state"),
    sessionId: nonEmptyId,
    recovery: usageLimitRecoverySchema.nullable(),
    fields: usageLimitRecoveryFieldsSchema,
    reason: z.string().trim().min(1).max(300).optional(),
  }),
  z.strictObject({
    type: z.literal("error"),
    id: nonEmptyId.optional(),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(500),
  }),
]);
export type DesktopWsServerMessage = z.infer<typeof desktopWsServerMessageSchema>;

/**
 * Extracts the bearer token from a `Sec-WebSocket-Protocol` header formatted as
 * `zerocanvas-desktop.v1, <token>`. Returns null if the protocol or token is missing.
 */
export function parseDesktopWsSubprotocolToken(header: string | undefined): string | null {
  if (!header) return null;
  const parts = header
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2 || parts[0] !== DESKTOP_WS_PROTOCOL) return null;
  const token = parts[1];
  return token && token.length >= 32 ? token : null;
}
