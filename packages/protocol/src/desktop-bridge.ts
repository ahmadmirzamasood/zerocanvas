/**
 * Desktop shell ↔ local loopback runtime wire protocol (P11-3, `docs/engineering/DESKTOP_AGENTS.md`).
 *
 * `apps/desktop` spawns `apps/desktop-server` bound strictly to `127.0.0.1` on an ephemeral port
 * with a per-launch random bearer token. Browser/Electron renderers authenticate WebSockets via
 * `Sec-WebSocket-Protocol: [DESKTOP_WS_PROTOCOL, token]` (same pattern as `ROOM_PROTOCOL`) so the
 * bearer token never appears in URLs or logs.
 */
import { z } from "zod";

export const DESKTOP_BRIDGE_VERSION = 1 as const;
export const DESKTOP_LOOPBACK_HOST = "127.0.0.1" as const;
export const DESKTOP_WS_PROTOCOL = "zerocanvas-desktop.v1" as const;
export const DESKTOP_MAX_WS_MESSAGE_BYTES = 1024 * 1024;
export const DESKTOP_IPC_GET_RUNTIME_CONFIG = "zerocanvas:desktop:get-runtime-config" as const;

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

/** Messages sent from the renderer to `apps/desktop-server` over `/ws`. */
export const desktopWsClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ping"),
    id: z.string().min(1).max(128),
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
    id: z.string().min(1).max(128),
    serverTime: z.string().datetime(),
  }),
  z.strictObject({
    type: z.literal("error"),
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
