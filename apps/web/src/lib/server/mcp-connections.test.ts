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

const { listMcpConnections, listMcpConnectionViews, revokeMcpConnection } = await import(
  "./mcp-connections.ts"
);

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
  projects: 3,
  projectIds: ["p1", "p2", "p9"],
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: "2026-12-08T10:00:00.000Z",
};

function setup(connections: object[] = [CONN]) {
  const record = vi.fn(async () => {});
  // The signed-in workspace's projects; "p9" belongs to another workspace (or was deleted).
  const list = vi.fn(async () => [
    { id: "p1", name: "Landing" },
    { id: "p2", name: "Blog" },
  ]);
  const ctx = {
    user: { id: "u1", email: "u1@example.com", name: "U1" },
    workspace: { id: "w1" },
    repos: { audit: { record }, projects: { list } },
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

  it("names only this workspace's projects, never another's", async () => {
    const { ctx, fetcher } = setup();
    const [view] = await listMcpConnectionViews(ctx, ENV, fetcher);
    expect(view).toEqual({
      id: "g1",
      client: "Claude Code",
      scopes: ["read", "write"],
      projects: 3,
      projectNames: ["Landing", "Blog"],
      createdAt: CONN.createdAt,
      lastUsedAt: CONN.lastUsedAt,
    });
    expect(JSON.stringify(view)).not.toContain("p9");
  });

  it("reads connections from a worker that predates project ids and last use", async () => {
    const { projectIds: _ids, lastUsedAt: _last, ...old } = CONN;
    const { ctx, fetcher } = setup([old]);
    const [view] = await listMcpConnectionViews(ctx, ENV, fetcher);
    expect(view).toMatchObject({ projects: 3, projectNames: null, lastUsedAt: null });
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
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("refuses to revoke a grant that isn't this user's in this workspace", async () => {
    // The worker lists only this user's grants here, so someone else's id isn't among them.
    const { ctx, fetcher, seen, record } = setup();
    await expect(revokeMcpConnection(ctx, ENV, "someone-elses", fetcher)).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
    expect(seen.map((r) => (r as { action: string }).action)).toEqual(["list"]);
    expect(record).not.toHaveBeenCalled();
  });

  it("rejects a malformed grant id without asking the worker", async () => {
    const { ctx, fetcher } = setup();
    for (const bad of ["", "../g1", "g1:x", "a".repeat(513)])
      await expect(revokeMcpConnection(ctx, ENV, bad, fetcher)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
