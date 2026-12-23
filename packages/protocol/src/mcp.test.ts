import { describe, expect, it } from "vitest";
import {
  ALLOWED_MCP_CLIENTS,
  isAllowedMcpClient,
  signMcpConnectionsRequest,
  signMcpConsentGrant,
  signMcpConsentRequest,
  signMcpUploadToken,
  verifyMcpConnectionsRequest,
  verifyMcpConsentGrant,
  verifyMcpConsentRequest,
  verifyMcpUploadToken,
} from "./mcp.ts";
import { signRoomToken, verifyRoomToken } from "./room.ts";

const SECRET = "test-room-secret-0123456789abcdefghij";
const req = {
  rid: "handle-12345678",
  client: "Claude Code",
  redirectHost: "localhost",
  scopes: ["read", "write"] as ("read" | "write")[],
};
const grant = {
  allow: true as const,
  rid: "handle-12345678",
  sub: "u1",
  ws: "w1",
  projects: ["p1"],
  scopes: ["read"] as ("read" | "write")[],
};

describe("MCP consent tokens", () => {
  it("round-trip and expire after 10 minutes", async () => {
    const t = await signMcpConsentRequest(req, SECRET, 1_000_000);
    expect(await verifyMcpConsentRequest(t, SECRET, 1_000_000)).toMatchObject(req);
    expect(await verifyMcpConsentRequest(t, SECRET, 1_000_000 + 11 * 60_000)).toBeNull();
    const g = await signMcpConsentGrant(grant, SECRET);
    expect(await verifyMcpConsentGrant(g, SECRET)).toMatchObject(grant);
  });

  it("can't be swapped for each other, forged, or used as a room token", async () => {
    const r = await signMcpConsentRequest(req, SECRET);
    const g = await signMcpConsentGrant(grant, SECRET);
    expect(await verifyMcpConsentGrant(r, SECRET)).toBeNull();
    expect(await verifyMcpConsentRequest(g, SECRET)).toBeNull();
    expect(await verifyMcpConsentGrant(g, `${SECRET}x`)).toBeNull();
    const [body, sig] = g.split(".");
    const forged = `${btoa(JSON.stringify({ ...grant, projects: ["other"] })).replace(/=+$/, "")}.${sig}`;
    expect(await verifyMcpConsentGrant(forged, SECRET)).toBeNull();
    expect((await verifyRoomToken(g, SECRET)).ok).toBe(false);
    const { token } = await signRoomToken(
      {
        sub: "u1",
        ws: "w1",
        pid: "p1",
        role: "owner",
        plan: "free",
        framework: "nextjs",
        templateId: "blank",
      },
      SECRET,
    );
    expect(await verifyMcpConsentGrant(token, SECRET)).toBeNull();
    expect(body).toBeTruthy();
  });
});

describe("MCP connections requests", () => {
  it("round-trip for one minute and can't stand in for consent tokens", async () => {
    const list = { action: "list" as const, sub: "u1", ws: "w1" };
    const t = await signMcpConnectionsRequest(list, SECRET, 1_000_000);
    expect(await verifyMcpConnectionsRequest(t, SECRET, 1_000_000)).toMatchObject(list);
    expect(await verifyMcpConnectionsRequest(t, SECRET, 1_000_000 + 61_000)).toBeNull();
    expect(await verifyMcpConnectionsRequest(t, `${SECRET}x`, 1_000_000)).toBeNull();
    const revoke = { action: "revoke" as const, sub: "u1", ws: "w1", grantId: "g1" };
    const r = await signMcpConnectionsRequest(revoke, SECRET);
    expect(await verifyMcpConnectionsRequest(r, SECRET)).toMatchObject(revoke);
    expect(await verifyMcpConsentGrant(r, SECRET)).toBeNull();
    const g = await signMcpConsentGrant(grant, SECRET);
    expect(await verifyMcpConnectionsRequest(g, SECRET)).toBeNull();
  });
});

describe("MCP upload tokens (P7-12)", () => {
  const claims = {
    sub: "u1",
    ws: "w1",
    pid: "p1",
    name: "hero.png",
    max: 5 * 1024 * 1024,
    jti: "abcdefghijklmnop0123",
  };

  it("round-trip for five minutes, then say they expired", async () => {
    const { token, expiresAt } = await signMcpUploadToken(claims, SECRET, 1_000_000);
    expect(expiresAt).toBe(1_000_000 + 300_000);
    expect(await verifyMcpUploadToken(token, SECRET, 1_000_000)).toMatchObject({
      ok: true,
      claims,
    });
    expect(await verifyMcpUploadToken(token, SECRET, 1_000_000 + 300_000)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("can't be forged or stand in for another MCP token, and others can't stand in for it", async () => {
    const { token } = await signMcpUploadToken(claims, SECRET);
    expect(await verifyMcpUploadToken(token, `${SECRET}x`)).toEqual({
      ok: false,
      reason: "invalid",
    });
    const [body, sig] = token.split(".");
    const bigger = btoa(JSON.stringify({ ...JSON.parse(atob(body ?? "")), max: 1e9 }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    expect(await verifyMcpUploadToken(`${bigger}.${sig}`, SECRET)).toMatchObject({ ok: false });
    expect(await verifyMcpConsentGrant(token, SECRET)).toBeNull();
    expect(await verifyMcpConnectionsRequest(token, SECRET)).toBeNull();
    const list = await signMcpConnectionsRequest({ action: "list", sub: "u1", ws: "w1" }, SECRET);
    expect(await verifyMcpUploadToken(list, SECRET)).toMatchObject({ ok: false });
    expect(await verifyMcpUploadToken("nope", SECRET)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("MCP client allowlist", () => {
  it("allows only Claude Code, Grok Build, Codex and Antigravity", () => {
    expect(ALLOWED_MCP_CLIENTS).toEqual(["Claude Code", "Grok Build", "Codex", "Antigravity"]);
    expect(isAllowedMcpClient("Antigravity")).toBe(true);
    expect(isAllowedMcpClient("Claude Code")).toBe(true);
    expect(isAllowedMcpClient("Grok Build")).toBe(true);
    expect(isAllowedMcpClient("Codex")).toBe(true);
    expect(isAllowedMcpClient("  claude code  ")).toBe(true);
    expect(isAllowedMcpClient("Cursor")).toBe(false);
    expect(isAllowedMcpClient("Windsurf")).toBe(false);
    expect(isAllowedMcpClient("")).toBe(false);
  });
});
