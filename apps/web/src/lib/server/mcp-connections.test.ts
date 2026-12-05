import type { WorkspaceContext } from "@zerocanvas/auth";
import { type McpConnection, verifyMcpConnectionsRequest } from "@zerocanvas/protocol";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => ({
  ApiFailure: class ApiFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
}));

const { listMcpConnections, revokeMcpConnection } = await import("./mcp-connections.ts");

const SECRET = "test-room-secret-0123456789abcdefghij";
const ENV = {
  ROOM_TOKEN_SECRET: SECRET,
  ZEROCANVAS_MCP_URL: "http://mcp.test",
  ZEROCANVAS_ENV: "local",
};
const CONN: McpConnection = {
  id: "g1",
  client: "Claude Code",
  scopes: ["read", "write"],
  projects: 2,
  createdAt: "2026-12-01T00:00:00.000Z",
};

function setup(connections: McpConnection[] = [CONN]) {
  const record = vi.fn(async () => {});
  const ctx = {
    user: { id: "u1", email: "u1@example.com", name: "U1" },
    workspace: { id: "w1" },
    repos: { audit: { record } },
  } as unknown as WorkspaceContext;
  const seen: unknown[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("http://mcp.test/connections");
    const auth = new Headers(init.headers).get("authorization") ?? "";
    const req = await verifyMcpConnectionsRequest(auth.replace("Bearer ", ""), SECRET);
    seen.push(req);
    return req?.action === "list" ? Response.json({ connections }) : Response.json({ ok: true });
  });
  return { ctx, record, fetcher, seen };
}

describe("MCP connections (Settings)", () => {
  it("asks the MCP worker with a request signed for this user and workspace", async () => {
    const { ctx, fetcher, seen } = setup();
    expect(await listMcpConnections(ctx, ENV, fetcher)).toEqual([CONN]);
    expect(seen[0]).toMatchObject({ action: "list", sub: "u1", ws: "w1" });
  });

  it("is empty where MCP isn't set up, and a plain error when the worker is down", async () => {
    const { ctx, fetcher } = setup();
    expect(await listMcpConnections(ctx, {}, fetcher)).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      listMcpConnections(ctx, ENV, async () => new Response("no", { status: 500 })),
    ).rejects.toMatchObject({ code: "INTEGRATION_UNAVAILABLE", status: 503 });
  });

  it("revokes only a listed connection, and audits it", async () => {
    const { ctx, fetcher, seen, record } = setup();
    await revokeMcpConnection(ctx, ENV, "g1", fetcher);
    expect(seen[1]).toMatchObject({ action: "revoke", sub: "u1", ws: "w1", grantId: "g1" });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "mcp.revoke", targetId: "Claude Code" }),
    );
    await expect(revokeMcpConnection(ctx, ENV, "other", fetcher)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(seen).toHaveLength(3);
  });
});
