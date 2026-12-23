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
