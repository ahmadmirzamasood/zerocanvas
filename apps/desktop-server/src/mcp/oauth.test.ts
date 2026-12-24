import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clientNameForProvider, type FetchLike, ZeroCanvasMcpManager } from "./oauth.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ZeroCanvasMcpManager", () => {
  it("maps local providers to allowed ZeroCanvas MCP client names", () => {
    expect(clientNameForProvider("claudeAgent")).toBe("Claude Code");
    expect(clientNameForProvider("codex")).toBe("Codex");
    expect(clientNameForProvider("grok")).toBe("Grok Build");
    expect(clientNameForProvider("antigravity")).toBe("Antigravity");
    // An agent the server doesn't list is refused, not passed off as another one.
    expect(() => clientNameForProvider("cursor")).toThrow(/Cursor/);
    expect(clientNameForProvider("claudeAgent", "Codex")).toBe("Codex");
  });

  it("completes PKCE OAuth handoff, rejects replayed state, persists grants, and refreshes tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-mcp-oauth-"));
    tempDirs.push(dir);
    const grantsFilePath = join(dir, "mcp-grants.json");

    let currentNow = Date.parse("2026-12-12T18:00:00.000Z");
    let registerCount = 0;
    let refreshCount = 0;

    const fakeFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://mcp.zerocanvas.app/oauth/register") {
        registerCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { client_name?: string };
        expect(body.client_name).toBe("Claude Code");
        return Response.json({ client_id: "client-desktop-1" }, { status: 201 });
      }
      if (url === "https://mcp.zerocanvas.app/oauth/token") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("grant_type") === "authorization_code") {
          expect(form.get("code")).toBe("auth-code-123");
          expect(form.get("code_verifier")?.length).toBeGreaterThanOrEqual(32);
          return Response.json({
            access_token: "access-token-v1",
            refresh_token: "refresh-token-v1",
            expires_in: 3600,
            scope: "read write offline_access",
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          refreshCount += 1;
          expect(form.get("refresh_token")).toBe("refresh-token-v1");
          return Response.json({
            access_token: "access-token-v2",
            refresh_token: "refresh-token-v2",
            expires_in: 3600,
            scope: "read write offline_access",
          });
        }
      }
      return new Response("Not found", { status: 404 });
    };

    const manager = new ZeroCanvasMcpManager({
      grantsFilePath,
      fetchImpl: fakeFetch,
      now: () => currentNow,
    });

    const start = await manager.startConnect({
      projectId: "proj_alpha",
      mcpUrl: "https://mcp.zerocanvas.app",
      provider: "claudeAgent",
      redirectUri: "http://127.0.0.1:41234/mcp/oauth/callback",
    });
    expect(start.status).toBe("needs_consent");
    if (start.status !== "needs_consent") throw new Error("expected needs_consent");
    expect(registerCount).toBe(1);
    expect(start.authUrl).toContain("code_challenge_method=S256");
    expect(start.authUrl).toContain("scope=read+write");

    const cb = await manager.handleCallback({ code: "auth-code-123", state: start.state });
    expect(cb.ok).toBe(true);
    if (!cb.ok) throw new Error("expected callback ok");
    expect(cb.mcpStatus.connected).toBe(true);
    expect(cb.mcpStatus.scopes).toEqual(["read", "write"]);
    // Status never leaks tokens.
    expect(JSON.stringify(cb.mcpStatus)).not.toContain("access-token");

    // Replaying the same state is rejected (single-use).
    const replay = await manager.handleCallback({ code: "auth-code-123", state: start.state });
    expect(replay.ok).toBe(false);
    expect(replay.status).toBe(400);

    // Reloading from disk restores the grant.
    const reloaded = new ZeroCanvasMcpManager({
      grantsFilePath,
      fetchImpl: fakeFetch,
      now: () => currentNow,
    });
    const token1 = await reloaded.getValidAccessToken("proj_alpha");
    expect(token1?.accessToken).toBe("access-token-v1");

    // Advance near expiry: refresh_token renews automatically.
    currentNow += 3550 * 1000;
    const token2 = await reloaded.getValidAccessToken("proj_alpha");
    expect(refreshCount).toBe(1);
    expect(token2?.accessToken).toBe("access-token-v2");

    // Subsequent startConnect returns connected immediately without re-registering.
    const secondStart = await reloaded.startConnect({
      projectId: "proj_alpha",
      mcpUrl: "https://mcp.zerocanvas.app",
      provider: "claudeAgent",
      redirectUri: "http://127.0.0.1:41234/mcp/oauth/callback",
    });
    expect(secondStart.status).toBe("connected");
    expect(registerCount).toBe(1);

    // Disconnect clears the grant.
    const disconnected = reloaded.disconnect("proj_alpha");
    expect(disconnected.connected).toBe(false);
    expect(await reloaded.getValidAccessToken("proj_alpha")).toBeNull();
  });
});

describe("connecting the open project inside the app (P11-23)", () => {
  const MCP = "https://mcp.zerocanvas.app";
  const REDIRECT = "http://127.0.0.1:41234/mcp/oauth/callback";

  /** The MCP worker's side: registration, the consent cookie, one code per grant, tokens. */
  function fakeServer() {
    const state = {
      registered: 0,
      known: new Set<string>(),
      authorizedBy: [] as string[],
      callbackStatus: 302,
      refreshStatus: 200,
      /** Failures before `refreshStatus` applies; 0 is a dropped connection. */
      refreshFailures: [] as number[],
      offline: false,
      redirectTo: null as string | null,
    };
    let current: URLSearchParams | null = null;
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      if (state.offline) throw new TypeError("fetch failed");
      if (url.pathname === "/oauth/register") {
        state.registered += 1;
        const client_id = `client-${state.registered}`;
        state.known.add(client_id);
        return Response.json({ client_id }, { status: 201 });
      }
      if (url.pathname === "/authorize") {
        const clientId = url.searchParams.get("client_id") ?? "";
        if (!state.known.has(clientId)) return new Response("unknown client", { status: 400 });
        expect(init?.redirect).toBe("manual");
        state.authorizedBy.push(clientId);
        current = url.searchParams;
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://zerocanvas.app/mcp/consent?request=signed-request",
            "set-cookie": "__Host-consent=abc; Path=/; HttpOnly; Secure",
          },
        });
      }
      if (url.pathname === "/authorize/callback") {
        expect(new Headers(init?.headers).get("cookie")).toBe("__Host-consent=abc");
        expect(url.searchParams.get("grant")).toBe("signed-grant");
        if (state.callbackStatus !== 302)
          return new Response("no", { status: state.callbackStatus });
        const back = new URL(state.redirectTo ?? current?.get("redirect_uri") ?? "");
        back.searchParams.set("code", "code-1");
        back.searchParams.set("state", current?.get("state") ?? "");
        return new Response(null, { status: 302, headers: { location: back.toString() } });
      }
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "refresh_token") {
        const failure = state.refreshFailures.shift();
        if (failure === 0) throw new TypeError("fetch failed");
        const status = failure ?? state.refreshStatus;
        if (status !== 200) return new Response("no", { status });
      }
      return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
    };
    return { state, fetchImpl };
  }

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "zc-mcp-in-app-"));
    tempDirs.push(dir);
    const server = fakeServer();
    const clock = { now: Date.parse("2026-12-24T10:00:00.000Z") };
    const open = () =>
      new ZeroCanvasMcpManager({
        grantsFilePath: join(dir, "mcp-grants.json"),
        fetchImpl: server.fetchImpl,
        now: () => clock.now,
        retryDelaysMs: [0, 0],
      });
    const connect = async (manager: ZeroCanvasMcpManager, projectId: string) => {
      const start = await manager.startConnect({
        projectId,
        mcpUrl: MCP,
        provider: "claudeAgent",
        redirectUri: REDIRECT,
        inApp: true,
      });
      if (start.status !== "needs_approval") throw new Error(`got ${start.status}`);
      expect(start.consentRequest).toBe("signed-request");
      return manager.approveInApp({ state: start.state, grant: "signed-grant" });
    };
    return { ...server, clock, open, connect };
  }

  it("connects without a browser page and reuses one client for every project", async () => {
    const { state, open, connect } = setup();
    expect(await connect(open(), "p1")).toMatchObject({ connected: true, projectId: "p1" });
    // After a restart too: the Free plan allows one connected client.
    expect(await connect(open(), "p2")).toMatchObject({ connected: true, projectId: "p2" });
    expect(state.registered).toBe(1);
    expect(open().getStatus("p1").connected).toBe(true);
  });

  it("registers again when the server no longer knows the client", async () => {
    const { state, open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    state.known.clear();
    expect(await connect(manager, "p2")).toMatchObject({ connected: true });
    expect(state.registered).toBe(2);
  });

  it("explains a refused connection and allows no second use of the same request", async () => {
    const { state, open } = setup();
    const manager = open();
    const start = await manager.startConnect({
      projectId: "p1",
      mcpUrl: MCP,
      provider: "claudeAgent",
      redirectUri: REDIRECT,
      inApp: true,
    });
    if (start.status !== "needs_approval") throw new Error("expected needs_approval");
    state.callbackStatus = 403;
    const approve = () => manager.approveInApp({ state: start.state, grant: "signed-grant" });
    await expect(approve()).rejects.toThrow(/Settings/);
    state.callbackStatus = 302;
    await expect(approve()).rejects.toThrow(/expired/);
  });

  it("refuses an answer that points anywhere but this app", async () => {
    const { state, open, connect } = setup();
    state.redirectTo = "http://127.0.0.1:9999/mcp/oauth/callback";
    await expect(connect(open(), "p1")).rejects.toThrow();
  });

  it("remembers that the user disconnected until they connect again", async () => {
    const { open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    expect(manager.disconnect("p1")).toMatchObject({ connected: false, disconnected: true });
    expect(open().getStatus("p1").disconnected).toBe(true);
    const again = await connect(manager, "p1");
    expect(again.connected).toBe(true);
    expect(again.disconnected).toBeUndefined();
  });

  it("treats access revoked in Settings as disconnected, but not a server outage", async () => {
    const { state, clock, open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    clock.now += 2 * 3600_000;
    state.refreshStatus = 503;
    expect(await manager.getValidAccessToken("p1")).toBeNull();
    expect(manager.getStatus("p1").connected).toBe(true);
    state.refreshStatus = 400;
    expect(await manager.getValidAccessToken("p1")).toBeNull();
    expect(manager.getStatus("p1")).toMatchObject({ connected: false, disconnected: true });
  });

  it("renews expired access through a brief outage", async () => {
    const { state, clock, open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    clock.now += 2 * 3600_000;
    state.refreshFailures = [0, 503];
    expect(await manager.getValidAccessToken("p1")).toMatchObject({ accessToken: "a" });
  });

  it("connects again when only the renewal keeps failing", async () => {
    const { state, clock, open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    clock.now += 2 * 3600_000;
    state.refreshStatus = 503;
    expect(await connect(manager, "p1")).toMatchObject({ connected: true });
    expect(await manager.getValidAccessToken("p1")).toMatchObject({ accessToken: "a" });
  });

  it("doesn't connect again when the renewal shows the user ended the access", async () => {
    const { state, clock, open, connect } = setup();
    const manager = open();
    await connect(manager, "p1");
    clock.now += 2 * 3600_000;
    state.refreshStatus = 400;
    await expect(connect(manager, "p1")).rejects.toThrow(/disconnected from this project/);
    expect(manager.getStatus("p1").disconnected).toBe(true);
    // The user's own click on Connect does.
    expect(await connect(manager, "p1")).toMatchObject({ connected: true });
  });

  it("says ZeroCanvas can't be reached when connecting offline", async () => {
    const { state, open, connect } = setup();
    state.offline = true;
    await expect(connect(open(), "p1")).rejects.toThrow(/Couldn't reach ZeroCanvas/);
  });
});
