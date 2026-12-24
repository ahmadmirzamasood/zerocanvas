import { describe, expect, it } from "vitest";
import { connectDesktopProject, shouldConnectOnOpen } from "./desktop-agent-access";

const RUNTIME = "http://127.0.0.1:5000";
const status = (connected: boolean) => ({ connected, projectId: "p1", scopes: [] });
const STATE = "s".repeat(32);

type Reply = { status?: number; body: unknown };

function setup(replies: Record<string, Reply | Reply[]>) {
  const calls: { url: string; body: Record<string, unknown>; token: string | null }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      token: new Headers(init?.headers).get("authorization"),
    });
    const entry = replies[url];
    const reply = Array.isArray(entry) ? entry.shift() : entry;
    return Response.json(reply?.body ?? {}, { status: reply?.status ?? 200 });
  };
  const run = () =>
    connectDesktopProject({
      bridge: { httpUrl: RUNTIME, token: "runtime-token" },
      mcpUrl: "https://mcp.test",
      projectId: "p1",
      provider: "claudeAgent",
      fetchImpl,
    });
  return { calls, run };
}

const NEEDS_APPROVAL = {
  body: {
    status: "needs_approval",
    state: STATE,
    consentRequest: "signed-request",
    mcpStatus: status(false),
  },
};

describe("connecting local agents to the open project (P11-23)", () => {
  it("approves with the signed-in session, without a page", async () => {
    const { calls, run } = setup({
      [`${RUNTIME}/mcp/oauth/start`]: NEEDS_APPROVAL,
      "/api/mcp/desktop-consent": { body: { grant: "signed-grant" } },
      [`${RUNTIME}/mcp/oauth/approve`]: { body: status(true) },
    });
    expect(await run()).toEqual({ outcome: "connected", mcpStatus: status(true) });
    expect(calls.map((c) => c.body)).toEqual([
      { projectId: "p1", mcpUrl: "https://mcp.test", provider: "claudeAgent", inApp: true },
      { request: "signed-request", projectId: "p1" },
      { state: STATE, grant: "signed-grant" },
    ]);
    // The key to the local runtime never goes to the server.
    expect(calls.map((c) => c.token)).toEqual([
      "Bearer runtime-token",
      null,
      "Bearer runtime-token",
    ]);
  });

  it("opens the approval page for an app version that can't do this yet", async () => {
    const { calls, run } = setup({
      [`${RUNTIME}/mcp/oauth/start`]: [
        { status: 400, body: { error: { code: "INVALID_INPUT", message: "x" } } },
        {
          body: {
            status: "needs_consent",
            authUrl: "https://mcp.test/authorize",
            state: STATE,
            mcpStatus: status(false),
          },
        },
      ],
    });
    expect(await run()).toMatchObject({ outcome: "page", authUrl: "https://mcp.test/authorize" });
    expect(calls[1]?.body).not.toHaveProperty("inApp");
  });

  it("passes on why the server or the runtime refused", async () => {
    const refused = (message: string) => ({
      status: 403,
      body: { error: { code: "FORBIDDEN", message } },
    });
    const server = setup({
      [`${RUNTIME}/mcp/oauth/start`]: NEEDS_APPROVAL,
      "/api/mcp/desktop-consent": refused("Verify your email first."),
    });
    expect(await server.run()).toEqual({ outcome: "failed", message: "Verify your email first." });
    expect(server.calls).toHaveLength(2);
    const runtime = setup({
      [`${RUNTIME}/mcp/oauth/start`]: NEEDS_APPROVAL,
      "/api/mcp/desktop-consent": { body: { grant: "g" } },
      [`${RUNTIME}/mcp/oauth/approve`]: refused("Your plan's limit is reached."),
    });
    expect(await runtime.run()).toEqual({
      outcome: "failed",
      message: "Your plan's limit is reached.",
    });
  });

  it("connects on opening a project only for a ready agent the user hasn't disconnected", () => {
    const ready = { provider: "claudeAgent", installed: true, authenticated: true } as const;
    const base = { provider: "claudeAgent", providers: [ready], mcpStatus: status(false) } as const;
    expect(shouldConnectOnOpen(base)).toBe(true);
    expect(shouldConnectOnOpen({ ...base, mcpStatus: null })).toBe(false);
    expect(shouldConnectOnOpen({ ...base, mcpStatus: status(true) })).toBe(false);
    expect(
      shouldConnectOnOpen({ ...base, mcpStatus: { ...status(false), disconnected: true } }),
    ).toBe(false);
    expect(shouldConnectOnOpen({ ...base, providers: [{ ...ready, authenticated: false }] })).toBe(
      false,
    );
    // Cursor can't connect to projects at all.
    expect(
      shouldConnectOnOpen({
        ...base,
        provider: "cursor",
        providers: [{ ...ready, provider: "cursor" }],
      }),
    ).toBe(false);
  });
});
