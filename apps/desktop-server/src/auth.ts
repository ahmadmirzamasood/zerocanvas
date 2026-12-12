/**
 * Loopback bearer-token and Origin validation for `apps/desktop-server` (P11-3).
 *
 * Every HTTP and WebSocket request must carry the per-launch random bearer token. Any request
 * that includes an `Origin` header (all browser/Electron renderer fetches and WebSocket upgrades)
 * must match one of the configured desktop app origins exactly. Tokens in URL query parameters
 * are never accepted.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { parseDesktopWsSubprotocolToken } from "@zerocanvas/protocol";

export type AuthFailure =
  | { ok: false; status: 401; code: "UNAUTHORIZED"; message: string }
  | { ok: false; status: 403; code: "FORBIDDEN_ORIGIN"; message: string };

export type AuthSuccess = {
  ok: true;
  origin: string | null;
  selectedSubprotocol?: string;
};

export type AuthResult = AuthSuccess | AuthFailure;

export type AuthConfig = {
  token: string;
  allowedOrigins: ReadonlySet<string>;
  /** When true, requests without an `Origin` header are also rejected with 403. */
  requireOrigin?: boolean;
};

/** Generates a 256-bit URL-safe per-launch bearer token. */
export function generateLaunchToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time string comparison via SHA-256 digests so token length cannot leak. */
export function constantTimeEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/** Normalizes a bare http(s) origin string, returning null for malformed or non-http(s) values. */
export function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Parses a comma-separated list of allowed origins into a normalized Set. */
export function parseAllowedOrigins(raw: string | readonly string[]): Set<string> {
  const items = typeof raw === "string" ? raw.split(",") : raw;
  const out = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const normalized = normalizeOrigin(trimmed);
    if (!normalized) {
      throw new Error(`Invalid allowed origin: ${trimmed}`);
    }
    out.add(normalized);
  }
  return out;
}

/** Extracts a bearer token from an `Authorization: Bearer <token>` header. */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  const token = match?.[1];
  return token && token.length >= 32 ? token : null;
}

function checkOrigin(
  originHeader: string | undefined,
  allowedOrigins: ReadonlySet<string>,
  requireOrigin: boolean,
): { ok: true; origin: string | null } | AuthFailure {
  if (!originHeader) {
    if (requireOrigin) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ORIGIN",
        message: "Origin header is required.",
      };
    }
    return { ok: true, origin: null };
  }
  const normalized = normalizeOrigin(originHeader);
  if (!normalized || !allowedOrigins.has(normalized)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ORIGIN",
      message: "Origin is not allowed.",
    };
  }
  return { ok: true, origin: normalized };
}

/** Validates Origin first, then `Authorization: Bearer <token>` for HTTP requests. */
export function verifyHttpRequest(req: IncomingMessage, config: AuthConfig): AuthResult {
  const originCheck = checkOrigin(
    req.headers.origin,
    config.allowedOrigins,
    Boolean(config.requireOrigin),
  );
  if (!originCheck.ok) return originCheck;

  const token = extractBearerToken(req.headers.authorization);
  if (!token || !constantTimeEqual(token, config.token)) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Missing or invalid bearer token.",
    };
  }
  return { ok: true, origin: originCheck.origin };
}

/** Validates Origin for CORS preflight requests (no credentials are sent on OPTIONS). */
export function verifyCorsPreflight(
  req: IncomingMessage,
  allowedOrigins: ReadonlySet<string>,
): { ok: true; origin: string } | AuthFailure {
  const check = checkOrigin(req.headers.origin, allowedOrigins, true);
  if (!check.ok) return check;
  if (!check.origin) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ORIGIN",
      message: "Origin header is required.",
    };
  }
  return { ok: true, origin: check.origin };
}

/**
 * Validates Origin and bearer token for WebSocket upgrade requests.
 * Accepts either `Authorization: Bearer <token>` or `Sec-WebSocket-Protocol: zerocanvas-desktop.v1, <token>`.
 */
export function verifyWsUpgrade(
  req: IncomingMessage,
  config: AuthConfig,
  protocolName: string,
): AuthResult {
  const originCheck = checkOrigin(
    req.headers.origin,
    config.allowedOrigins,
    Boolean(config.requireOrigin),
  );
  if (!originCheck.ok) return originCheck;

  const headerToken = extractBearerToken(req.headers.authorization);
  if (headerToken && constantTimeEqual(headerToken, config.token)) {
    return { ok: true, origin: originCheck.origin };
  }

  const subprotocolHeader = req.headers["sec-websocket-protocol"];
  const rawProtocol = Array.isArray(subprotocolHeader) ? subprotocolHeader[0] : subprotocolHeader;
  const subprotocolToken = parseDesktopWsSubprotocolToken(rawProtocol);
  if (subprotocolToken && constantTimeEqual(subprotocolToken, config.token)) {
    return { ok: true, origin: originCheck.origin, selectedSubprotocol: protocolName };
  }

  return {
    ok: false,
    status: 401,
    code: "UNAUTHORIZED",
    message: "Missing or invalid bearer token.",
  };
}
