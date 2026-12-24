/**
 * MCP consent hand-off (P7-6, SECURITY: MCP row). The MCP worker is the OAuth authorization
 * server, but the user signs in on the app. So `/authorize` on the MCP worker sends the browser
 * to the app's consent page with a signed **consent request**, and the app sends it back with a
 * signed **consent grant** naming the workspace, projects and scopes the user chose. Both are
 * HMAC-SHA256 with ROOM_TOKEN_SECRET (held by the web app and the MCP worker), domain-separated
 * by a label so neither can pass as the other or as a room token, and valid for 10 minutes.
 */
import { z } from "zod";
import type { AgentProvider } from "./agent-models.ts";

export const MCP_SCOPES = ["read", "write"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
export const ALLOWED_MCP_CLIENTS = ["Claude Code", "Grok Build", "Codex", "Antigravity"] as const;
export type AllowedMcpClient = (typeof ALLOWED_MCP_CLIENTS)[number];

/**
 * The name each local agent connects under. An agent that isn't listed can't connect; it must never
 * borrow another one's name, because users approve access by that name.
 */
export const MCP_CLIENT_FOR_PROVIDER: Readonly<Partial<Record<AgentProvider, AllowedMcpClient>>> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  grok: "Grok Build",
  antigravity: "Antigravity",
};

/** Returns true when an OAuth client name matches one of the supported MCP clients. */
export function isAllowedMcpClient(clientName: string): boolean {
  const normalized = clientName.trim().toLowerCase();
  return ALLOWED_MCP_CLIENTS.some((name) => name.toLowerCase() === normalized);
}

export const MCP_CONSENT_TTL_SECONDS = 10 * 60;
/** Projects one connection may reach. */
export const MCP_MAX_PROJECTS = 50;

const handle = z.string().min(8).max(512);

export const mcpConsentRequestSchema = z.strictObject({
  v: z.literal(1),
  /** The provider's consent handle; binds the grant to one authorization in one browser. */
  rid: handle,
  client: z.string().max(200),
  /** Hostname the client redirects to, shown so users can spot a look-alike client. */
  redirectHost: z.string().max(253),
  scopes: z.array(z.enum(MCP_SCOPES)).max(2),
  exp: z.number().int(),
});
export type McpConsentRequest = z.infer<typeof mcpConsentRequestSchema>;

export const mcpConsentGrantSchema = z.discriminatedUnion("allow", [
  z.strictObject({
    v: z.literal(1),
    allow: z.literal(true),
    rid: handle,
    sub: z.string().min(1),
    ws: z.string().min(1),
    projects: z.array(z.string().min(1).max(64)).min(1).max(MCP_MAX_PROJECTS),
    scopes: z.array(z.enum(MCP_SCOPES)).min(1).max(2),
    /** Approved inside the desktop app for its open project, without the consent page (P11-23). */
    desktop: z.literal(true).optional(),
    exp: z.number().int(),
  }),
  z.strictObject({ v: z.literal(1), allow: z.literal(false), rid: handle, exp: z.number().int() }),
]);
export type McpConsentGrant = z.infer<typeof mcpConsentGrantSchema>;

/** What a connection may do, stored encrypted with the grant (`props`). */
export type McpGrantProps = {
  userId: string;
  workspaceId: string;
  projectIds: string[];
  scopes: McpScope[];
};

const enc = new TextEncoder();
const b64u = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const fromB64u = (s: string): Uint8Array<ArrayBuffer> | null => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
      c.charCodeAt(0),
    );
  } catch {
    return null;
  }
};

async function key(secret: string, usage: "sign" | "verify") {
  if (secret.length < 32) throw new Error("ROOM_TOKEN_SECRET must be at least 32 characters");
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

type Label = "mcp-consent-request" | "mcp-consent-grant" | "mcp-connections" | "mcp-upload";

async function sign(label: Label, payload: object, secret: string): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign(
    "HMAC",
    await key(secret, "sign"),
    enc.encode(`${label}.${body}`),
  );
  return `${body}.${b64u(new Uint8Array(sig))}`;
}

async function verify<T>(
  label: Label,
  token: string,
  secret: string,
  schema: z.ZodType<T>,
  now: number,
) {
  const out = await check(label, token, secret, schema, now);
  return out.ok ? out.claims : null;
}

/** `verify`, saying why a token is refused, for callers that tell an expired link apart. */
async function check<T>(
  label: Label,
  token: string,
  secret: string,
  schema: z.ZodType<T>,
  now: number,
): Promise<{ ok: true; claims: T } | { ok: false; reason: "invalid" | "expired" }> {
  const invalid = { ok: false as const, reason: "invalid" as const };
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined || token.length > 8192) return invalid;
  const sigBytes = fromB64u(sig);
  const bodyBytes = fromB64u(body);
  if (!sigBytes || !bodyBytes) return invalid;
  const ok = await crypto.subtle.verify(
    "HMAC",
    await key(secret, "verify"),
    sigBytes,
    enc.encode(`${label}.${body}`),
  );
  if (!ok) return invalid;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return invalid;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return invalid;
  const exp = (parsed.data as { exp: number }).exp;
  return exp * 1000 > now ? { ok: true, claims: parsed.data } : { ok: false, reason: "expired" };
}

const expiry = (now: number) => Math.floor(now / 1000) + MCP_CONSENT_TTL_SECONDS;

export function signMcpConsentRequest(
  input: Omit<McpConsentRequest, "v" | "exp">,
  secret: string,
  now = Date.now(),
) {
  return sign("mcp-consent-request", { v: 1, ...input, exp: expiry(now) }, secret);
}

export function verifyMcpConsentRequest(token: string, secret: string, now = Date.now()) {
  return verify("mcp-consent-request", token, secret, mcpConsentRequestSchema, now);
}

type GrantInput =
  | Omit<Extract<McpConsentGrant, { allow: true }>, "v" | "exp">
  | Omit<Extract<McpConsentGrant, { allow: false }>, "v" | "exp">;

export function signMcpConsentGrant(input: GrantInput, secret: string, now = Date.now()) {
  return sign("mcp-consent-grant", { v: 1, ...input, exp: expiry(now) }, secret);
}

export function verifyMcpConsentGrant(token: string, secret: string, now = Date.now()) {
  return verify("mcp-consent-grant", token, secret, mcpConsentGrantSchema, now);
}

/**
 * Settings → Connections (SECURITY: MCP row, "revoke in Settings"). The app lists and revokes a
 * user's MCP connections by calling the MCP worker, which holds the grants, with a request
 * signed like the consent tokens but under its own label and valid for one minute. Revoking is
 * idempotent, so a replay inside that minute changes nothing more.
 */
export const MCP_CONNECTIONS_TTL_SECONDS = 60;

/** A grant id as the app accepts it from the browser (the `:grantId` route segment). */
export const mcpGrantIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);

export const mcpConnectionsRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    v: z.literal(1),
    action: z.literal("list"),
    sub: z.string().min(1),
    ws: z.string().min(1),
    exp: z.number().int(),
  }),
  z.strictObject({
    v: z.literal(1),
    action: z.literal("revoke"),
    sub: z.string().min(1),
    ws: z.string().min(1),
    grantId: mcpGrantIdSchema,
    exp: z.number().int(),
  }),
]);
export type McpConnectionsRequest = z.infer<typeof mcpConnectionsRequestSchema>;

/**
 * One connected client, as the MCP worker reports it to the app (never tokens). `projectIds` and
 * `lastUsedAt` default to null so either side can deploy first; grants made before P7-6's
 * Settings page recorded only a project count.
 */
export const mcpConnectionSchema = z.strictObject({
  id: z.string(),
  client: z.string(),
  scopes: z.array(z.enum(MCP_SCOPES)),
  projects: z.number().int().nonnegative().nullable(),
  projectIds: z.array(z.string().min(1).max(64)).max(MCP_MAX_PROJECTS).nullable().default(null),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable().default(null),
});
export type McpConnection = z.infer<typeof mcpConnectionSchema>;
export const mcpConnectionsResponseSchema = z.strictObject({
  connections: z.array(mcpConnectionSchema),
});

/**
 * What Settings → Connections shows: project ids resolved to names in the signed-in workspace
 * (a project deleted since is left out, so `projects` can be larger than the names).
 */
export const mcpConnectionViewSchema = mcpConnectionSchema
  .omit({ projectIds: true })
  .extend({ projectNames: z.array(z.string()).nullable() });
export type McpConnectionView = z.infer<typeof mcpConnectionViewSchema>;
export const mcpConnectionsViewResponseSchema = z.strictObject({
  connections: z.array(mcpConnectionViewSchema),
});

type ConnectionsInput =
  | Omit<Extract<McpConnectionsRequest, { action: "list" }>, "v" | "exp">
  | Omit<Extract<McpConnectionsRequest, { action: "revoke" }>, "v" | "exp">;

export function signMcpConnectionsRequest(
  input: ConnectionsInput,
  secret: string,
  now = Date.now(),
) {
  const exp = Math.floor(now / 1000) + MCP_CONNECTIONS_TTL_SECONDS;
  return sign("mcp-connections", { v: 1, ...input, exp }, secret);
}

export function verifyMcpConnectionsRequest(token: string, secret: string, now = Date.now()) {
  return verify("mcp-connections", token, secret, mcpConnectionsRequestSchema, now);
}

/**
 * Image uploads from an MCP client (P7-12). `prepare_image_upload` on the MCP worker checks the
 * grant, the write scope and the plan, then returns `APP/api/uploads/mcp/<token>`. The app
 * accepts one PUT or POST of the raw bytes with it, runs the same checks as an editor upload and
 * adds the asset to the document. Signed like the consent tokens under its own label; `jti` makes
 * it single-use (the app claims it in D1 before reading the body). Five minutes.
 */
export const MCP_UPLOAD_TTL_SECONDS = 5 * 60;
export const MCP_UPLOAD_PATH = "/api/uploads/mcp/";

export const mcpUploadClaimsSchema = z.strictObject({
  v: z.literal(1),
  sub: z.string().min(1),
  ws: z.string().min(1),
  pid: z.string().min(1).max(64),
  /** File name the agent gave; the type is sniffed from the bytes and must match it. */
  name: z.string().min(1).max(255),
  /** Largest body accepted: the plan's per-file size when the URL was issued. */
  max: z.number().int().positive(),
  jti: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  iat: z.number().int(),
  exp: z.number().int(),
});
export type McpUploadClaims = z.infer<typeof mcpUploadClaimsSchema>;

export async function signMcpUploadToken(
  input: Omit<McpUploadClaims, "v" | "iat" | "exp">,
  secret: string,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const iat = Math.floor(now / 1000);
  const exp = iat + MCP_UPLOAD_TTL_SECONDS;
  return {
    token: await sign("mcp-upload", { v: 1, ...input, iat, exp }, secret),
    expiresAt: exp * 1000,
  };
}

export function verifyMcpUploadToken(token: string, secret: string, now = Date.now()) {
  return check("mcp-upload", token, secret, mcpUploadClaimsSchema, now);
}
