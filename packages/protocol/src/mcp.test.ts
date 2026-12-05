import { describe, expect, it } from "vitest";
import {
  signMcpConnectionsRequest,
  signMcpConsentGrant,
  signMcpConsentRequest,
  verifyMcpConnectionsRequest,
  verifyMcpConsentGrant,
  verifyMcpConsentRequest,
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
