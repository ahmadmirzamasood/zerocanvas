/**
 * ZeroCanvas's remote MCP server (PRD F24, ARCHITECTURE §9, P7-6): streamable HTTP at `/mcp`,
 * behind OAuth 2.1 (`@cloudflare/workers-oauth-provider`, PKCE, short-lived access tokens with
 * rotating refresh tokens). This worker is both the authorization server and the resource.
 *
 * Consent: `/authorize` parses the client's request, opens a consent transaction bound to this
 * browser, and sends the user to the app's consent page with a signed consent request. The app
 * (where the user is signed in) sends them back to `/authorize/callback` with a signed grant
 * naming the workspace, projects and scopes they chose; only then is the authorization completed.
 * Only Worker entrypoints may be exported from this module.
 */

import { env as globalEnv } from "cloudflare:workers";
import {
  AuthorizationError,
  type OAuthHelpers,
  OAuthProvider,
} from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import { createDb, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import {
  isAllowedMcpClient,
  MCP_MAX_PROJECTS,
  type McpConnection,
  type McpGrantProps,
  type McpScope,
  redactLogs,
  signMcpConsentRequest,
  verifyMcpConnectionsRequest,
  verifyMcpConsentGrant,
} from "@zerocanvas/protocol";
import { type AgentToolsRpc, createZeroCanvasServer } from "./server.ts";

type McpEnv = Env & { ROOM_TOKEN_SECRET: string; OAUTH_PROVIDER: OAuthHelpers };

redactLogs();

const SCOPES = ["read", "write", "offline_access"];

function page(status: number, title: string, body: string): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto"><h1>${esc(title)}</h1><p>${esc(body)}</p></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" } },
  );
}

function withHeaders(res: Response, extra: Headers): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of extra) out.headers.append(k, v);
  return out;
}

async function authorize(request: Request, env: McpEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const described = await oauth.describeConsent(authRequest);
  if (!isAllowedMcpClient(described.clientName)) {
    return page(
      403,
      "Client not supported",
      "Only Claude Code, Grok Build, Codex and Antigravity can connect to ZeroCanvas.",
    );
  }
  const tx = await oauth.beginConsent(authRequest);
  const scopes = authRequest.scope.filter((s): s is McpScope => s === "read" || s === "write");
  const token = await signMcpConsentRequest(
    {
      rid: tx.handle,
      client: described.clientName.slice(0, 200),
      redirectHost: described.redirectHost.slice(0, 253),
      scopes: scopes.length ? scopes : ["read"],
    },
    env.ROOM_TOKEN_SECRET,
  );
  const consent = new URL("/mcp/consent", env.ZEROCANVAS_APP_URL);
  consent.searchParams.set("request", token);
  return withHeaders(Response.redirect(consent.toString(), 302), tx.headers);
}

async function callback(request: Request, env: McpEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const token = new URL(request.url).searchParams.get("grant") ?? "";
  const grant = await verifyMcpConsentGrant(token, env.ROOM_TOKEN_SECRET);
  if (!grant) return page(400, "This link expired", "Start connecting again from your MCP client.");
  if (!grant.allow) {
    const denied = await oauth.denyConsent(request, grant.rid);
    return withHeaders(Response.redirect(denied.redirectTo, 302), denied.headers);
  }
  const db = createDb(env.DB as unknown as Parameters<typeof createDb>[0]);
  const membership = await workspacesRepo(db).membership(grant.sub, grant.ws);
  if (!membership) return page(403, "No access", "You aren't a member of that workspace.");
  const approved = await oauth.approveConsent(request, grant.rid, {
    scope: [...grant.scopes, "offline_access"],
  });
  // Approved inside the desktop app (P11-23): only ever for that app's own address and one project.
  if (
    grant.desktop &&
    (new URL(approved.request.redirectUri).hostname !== "127.0.0.1" || grant.projects.length !== 1)
  )
    return page(400, "Can't connect", "Start connecting again from the ZeroCanvas app.");
  // Connected clients per workspace (BILLING §3): count this user's other clients there.
  const max = limitFor(planForWorkspace(membership.workspace), "mcpClients");
  const grants = await oauth.listUserGrants(grant.sub);
  const others = new Set(
    grants.items
      .filter(
        (g) => g.metadata?.workspaceId === grant.ws && g.clientId !== approved.request.clientId,
      )
      .map((g) => g.clientId),
  );
  if (others.size >= max)
    return page(
      403,
      "Too many connected clients",
      `Your plan allows ${max} connected MCP client${max === 1 ? "" : "s"} per workspace. Disconnect one in ZeroCanvas under Settings → Connections, then try again.`,
    );
  // The desktop app is one client with a grant per project, so a new one replaces only the grant
  // for the same project. Every other client keeps the default: its new grant replaces all of its.
  const replaced = grant.desktop
    ? grants.items.filter((g) => {
        const ids: unknown = g.metadata?.projectIds;
        return (
          g.metadata?.workspaceId === grant.ws &&
          g.clientId === approved.request.clientId &&
          Array.isArray(ids) &&
          ids.length === 1 &&
          ids[0] === grant.projects[0]
        );
      })
    : [];
  const props: McpGrantProps = {
    userId: grant.sub,
    workspaceId: grant.ws,
    projectIds: grant.projects,
    scopes: grant.scopes,
  };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: grant.sub,
    // Shown in Settings → Connections, which names the projects. The ids aren't secret (they're in
    // every project URL); what the client may do is enforced from the encrypted props alone.
    metadata: {
      workspaceId: grant.ws,
      scopes: grant.scopes,
      projects: grant.projects.length,
      projectIds: grant.projects,
    },
    scope: approved.request.scope,
    props,
    ...(grant.desktop ? { revokeExistingGrants: false } : {}),
  });
  for (const old of replaced) await removeGrant(env, db, grant.ws, grant.sub, old.id);
  return withHeaders(Response.redirect(redirectTo, 302), approved.headers);
}

/** Deletes the grant, every access and refresh token issued under it, and what we keep about it. */
async function removeGrant(
  env: McpEnv,
  db: ReturnType<typeof createDb>,
  workspaceId: string,
  userId: string,
  grantId: string,
): Promise<void> {
  await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  await env.OAUTH_KV.delete(lastUsedKey(grantId));
  await forWorkspace(db, workspaceId).mcpGrants.removeGrant(grantId);
}

/**
 * Settings → Connections (SECURITY: MCP row): the app, with a request it signed for one user and
 * workspace, lists that user's connections there or revokes one. Revoking deletes the grant and
 * every token issued under it, so the client is cut off at its next call.
 */
async function connections(request: Request, env: McpEnv): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const req = await verifyMcpConnectionsRequest(token, env.ROOM_TOKEN_SECRET);
  if (!req) return Response.json({ error: "forbidden" }, { status: 403 });
  const oauth = env.OAUTH_PROVIDER;
  const mine = async () => {
    const items = [];
    let cursor: string | undefined;
    do {
      const page = await oauth.listUserGrants(req.sub, { cursor });
      items.push(...page.items.filter((g) => g.metadata?.workspaceId === req.ws));
      cursor = page.cursor;
    } while (cursor);
    return items;
  };
  const grants = await mine();
  const db = createDb(env.DB as unknown as Parameters<typeof createDb>[0]);
  const created = forWorkspace(db, req.ws).mcpGrants;
  if (req.action === "revoke") {
    // Only a grant of this user in this workspace; anything else looks like it's already gone.
    if (grants.some((g) => g.id === req.grantId)) {
      await removeGrant(env, db, req.ws, req.sub, req.grantId);
    }
    return Response.json({ ok: true });
  }
  const list: McpConnection[] = [];
  for (const g of grants) {
    const [client, lastUsedAt, own] = await Promise.all([
      oauth.lookupClient(g.clientId),
      env.OAUTH_KV.get(lastUsedKey(g.id)),
      created.projectIds(g.id),
    ]);
    const scopes = (Array.isArray(g.metadata?.scopes) ? g.metadata.scopes : g.scope).filter(
      (s: unknown): s is McpScope => s === "read" || s === "write",
    );
    const ids: unknown = g.metadata?.projectIds;
    list.push({
      id: g.id,
      client: (client?.clientName || g.clientId).slice(0, 200),
      scopes,
      projects: typeof g.metadata?.projects === "number" ? g.metadata.projects + own.length : null,
      projectIds: Array.isArray(ids)
        ? [...ids.filter((id): id is string => typeof id === "string"), ...own].slice(
            0,
            MCP_MAX_PROJECTS,
          )
        : null,
      createdAt: new Date(g.createdAt * (g.createdAt < 1e12 ? 1000 : 1)).toISOString(),
      lastUsedAt,
    });
  }
  return Response.json({ connections: list });
}

/**
 * Last use of a connection, for Settings → Connections. Written at most every few minutes per
 * grant (per isolate) so busy clients don't turn every tool call into a KV write; kept as long as
 * a refresh token lives, and deleted on revoke.
 */
const LAST_USED_EVERY_MS = 5 * 60_000;
const LAST_USED_TTL_SECONDS = 30 * 24 * 60 * 60;
const lastUsedWritten = new Map<string, number>();
const lastUsedKey = (grantId: string) => `zc:last-used:${grantId}`;

/** Issued tokens are `userId:grantId:secret`. */
function grantIdOf(token: string): string | null {
  const parts = token.split(":");
  return parts[parts.length - 2] || null;
}

function recordLastUsed(
  env: McpEnv,
  grantId: string | null,
  execution: ExecutionContext,
  now = Date.now(),
) {
  if (!grantId) return;
  if (now - (lastUsedWritten.get(grantId) ?? 0) < LAST_USED_EVERY_MS) return;
  lastUsedWritten.set(grantId, now);
  if (lastUsedWritten.size > 10_000) lastUsedWritten.clear();
  execution.waitUntil(
    env.OAUTH_KV.put(lastUsedKey(grantId), new Date(now).toISOString(), {
      expirationTtl: LAST_USED_TTL_SECONDS,
    }).catch(() => {}),
  );
}

const defaultHandler = {
  async fetch(request: Request, env: McpEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/" || pathname === "/health")
        return Response.json({ worker: "zerocanvas-mcp", ok: true });
      if (pathname === "/authorize") return await authorize(request, env);
      if (pathname === "/authorize/callback") return await callback(request, env);
      if (pathname === "/connections") return await connections(request, env);
    } catch (e) {
      if (!(e instanceof AuthorizationError)) throw e;
      if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return page(400, "Can't connect", e.description ?? "The request was invalid.");
    }
    return new Response("Not found", { status: 404 });
  },
};

const apiHandler = {
  async fetch(request: Request, env: McpEnv, execution: ExecutionContext): Promise<Response> {
    // The provider passes the grant's props and the verified token (`auth`).
    const ctx = execution as ExecutionContext<McpGrantProps> & {
      auth: { clientId?: string; scope: string[]; token: string };
    };
    const props = ctx.props;
    const grantId = grantIdOf(ctx.auth.token);
    recordLastUsed(env, grantId, execution);
    // A token's scopes can only narrow the grant; take the stricter of the two.
    const scopes = props.scopes.filter((s) => ctx.auth.scope.includes(s));
    if (!scopes.includes("read")) return new Response("insufficient_scope", { status: 403 });
    const clientId = ctx.auth.clientId ?? "unknown";
    const handler = createMcpHandler(() =>
      createZeroCanvasServer({
        env: {
          DB: env.DB,
          AGENT: env.AGENT as unknown as AgentToolsRpc,
          ROOM_TOKEN_SECRET: env.ROOM_TOKEN_SECRET,
          ZEROCANVAS_APP_URL: env.ZEROCANVAS_APP_URL,
        },
        props: { ...props, scopes },
        clientId,
        grantId,
        // Read only when a tool marks what it wrote (comment replies), not on every request.
        clientName: async () => (await env.OAUTH_PROVIDER.lookupClient(clientId))?.clientName,
      }),
    );
    return handler.fetch(request);
  },
};

const base = (globalEnv as unknown as { ZEROCANVAS_MCP_URL: string }).ZEROCANVAS_MCP_URL;

export default new OAuthProvider<McpEnv>({
  apiRoute: "/mcp",
  apiHandler,
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  scopesSupported: SCOPES,
  requiredScopes: ["read"],
  clientIdMetadataDocumentEnabled: true,
  // Short-lived access, rotating refresh (SECURITY: MCP row).
  accessTokenTTL: 60 * 60,
  refreshTokenTTL: 30 * 24 * 60 * 60,
  resourceMetadata: { resource: `${base}/mcp`, authorization_servers: [base] },
});
