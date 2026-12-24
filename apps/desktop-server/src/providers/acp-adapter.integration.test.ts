import { rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  ACP_PROVIDERS,
  type AcpProvider,
  type AgentModelSelection,
  acpDefaultModelSlug,
  agentModelSelectionSchema,
  type ProviderRuntimeEvent,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProviderAdapter, type AcpProviderAdapterOptions } from "./acp-adapter.ts";
import { createFakeAcpCli, type FakeAcpOptions } from "./fake-acp-cli.fixture.ts";
import { ProviderRegistry } from "./registry.ts";
import type { McpServerInjection } from "./types.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const INJECTION: McpServerInjection = {
  name: "zerocanvas",
  transport: "http",
  url: "http://127.0.0.1:8789/mcp",
  bearerToken: "test-token",
  projectId: "proj-1",
};

function setup(
  fake: FakeAcpOptions = {},
  provider: AcpProvider = "cursor",
  options: Partial<AcpProviderAdapterOptions> = {},
) {
  const cli = createFakeAcpCli(fake);
  const adapter = new AcpProviderAdapter({
    provider,
    defaultConfig: { binaryPath: cli.binaryPath, env: cli.env },
    ...options,
  });
  const events: ProviderRuntimeEvent[] = [];
  adapter.subscribe((event) => {
    events.push(event);
  });
  cleanups.push(async () => {
    await adapter.stopAll();
    rmSync(cli.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pick = (model = acpDefaultModelSlug(provider), reasoningEffort?: string) =>
    agentModelSelectionSchema.parse({
      provider,
      model,
      ...(reasoningEffort ? { options: { reasoningEffort } } : {}),
    });
  const start = (mcpInjection: McpServerInjection | undefined = INJECTION) =>
    adapter.startSession({ cwd: cli.dir, selection: pick(), mcpInjection });
  /** Sends a turn and resolves with the event that ended it. */
  const run = async (sessionId: string, prompt: string, selection?: AgentModelSelection) => {
    const { turnId } = await adapter.sendTurn({ sessionId, prompt, selection });
    return ended(turnId);
  };
  const waitFor = async (match: (e: ProviderRuntimeEvent) => boolean) => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      const found = events.find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("Timed out waiting for an ACP event.");
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const ended = (turnId: string) =>
    waitFor(
      (e) =>
        (e.type === "turn.completed" ||
          e.type === "turn.failed" ||
          e.type === "turn.interrupted") &&
        e.turnId === turnId,
    );
  const sent = (method: string) => cli.messages().filter((m) => m.method === method);
  return { cli, adapter, events, pick, start, run, waitFor, ended, sent };
}

describe("ACP agent detection", () => {
  it("has an adapter for all 6 ACP agents", () => {
    const registry = new ProviderRegistry();
    for (const provider of ACP_PROVIDERS) {
      expect(registry.getAdapter(provider)?.provider).toBe(provider);
    }
  });

  it("reports a signed-in agent as ready and lists the models it offers", async () => {
    const { adapter, sent } = setup();
    const status = await adapter.probe();
    expect(status).toMatchObject({ installed: true, authenticated: true, version: "1.2.3" });
    expect(status.problem).toBeUndefined();

    const models = await adapter.discoverModels();
    expect(models.map((m) => [m.slug, m.label])).toEqual([
      ["cursor-default", "Default (Auto)"],
      ["auto", "Auto"],
      ["big-1", "Big 1"],
    ]);
    const levels = models[0]?.capabilities.reasoningEffortLevels ?? [];
    expect(levels.map((l) => l.value)).toEqual(["low", "medium", "high"]);
    expect(levels.find((l) => l.isDefault)?.value).toBe("medium");
    // One handshake serves both, and its session doesn't stay in the agent's history.
    expect(sent("session/new")).toHaveLength(1);
    expect(sent("session/delete")).toHaveLength(1);
  });

  it.each(["refuses", "status-signed-out"] as const)(
    "reports a signed-out agent (%s)",
    async (auth) => {
      const status = await setup({ auth }).adapter.probe();
      expect(status).toMatchObject({
        installed: true,
        authenticated: false,
        problem: "signed-out",
      });
    },
  );

  it("does not call an agent without ACP support signed out", async () => {
    const status = await setup({ noAcp: true }).adapter.probe();
    expect(status).toMatchObject({ installed: true, authenticated: false, problem: "unavailable" });
  });

  it("does not mistake a code editor's launcher for the agent", async () => {
    const { adapter, sent } = setup({
      version: "1.107.0\n0123456789abcdef0123456789abcdef01234567\nx64",
    });
    expect(await adapter.probe()).toMatchObject({ installed: false, authenticated: false });
    expect(sent("initialize")).toHaveLength(0);
  });

  it("starts each agent with its own command", async () => {
    const expected: Record<AcpProvider, string[]> = {
      cursor: ["acp"],
      devin: ["acp"],
      antigravity: ["acp", "--process-per-session"],
      grok: ["agent", "stdio"],
      droid: ["exec", "--output-format", "acp-daemon"],
      opencode: ["acp"],
    };
    await Promise.all(
      ACP_PROVIDERS.map(async (provider) => {
        const { adapter, cli } = setup({}, provider);
        expect((await adapter.probe()).authenticated).toBe(true);
        const launch = cli.messages().find((m) => m.argv);
        expect(launch?.argv).toEqual(expected[provider]);
        expect(launch?.env?.DROID_DISABLE_AUTO_UPDATE).toBe(provider === "droid" ? "true" : "");
      }),
    );
  });

  it("uses Grok's saved sign-in, and never starts another agent's sign-in", async () => {
    const grok = setup({ authMethods: ["cached_token"] }, "grok");
    expect((await grok.adapter.probe()).authenticated).toBe(true);
    expect(grok.sent("authenticate")[0]?.params?.methodId).toBe("cached_token");

    const cursor = setup({ authMethods: ["browser_login"] }, "cursor");
    expect((await cursor.adapter.probe()).problem).toBe("signed-out");
    expect(cursor.sent("authenticate")).toHaveLength(0);
  });
});

describe("ACP agent sessions", () => {
  it("streams a turn: messages apart, each tool step once", async () => {
    const { start, run, events } = setup({ httpMcp: true });
    const { sessionId } = await start();
    expect(await run(sessionId, "Build a hero")).toMatchObject({
      type: "turn.completed",
      outputText: "Reading the page.\n\nDone é.",
    });
    const steps = events.flatMap((e) => (e.type === "turn.tool" ? [[e.toolName, e.status]] : []));
    expect(steps).toEqual([
      ["get_design_context", "started"],
      ["get_design_context", "completed"],
    ]);
    expect(events.some((e) => e.type === "turn.delta" && e.channel === "thinking")).toBe(true);
  });

  it("does not cut off a turn that outlasts the request timeout", async () => {
    const { start, run } = setup({}, "cursor", { rpcTimeoutMs: 300 });
    const { sessionId } = await start();
    expect((await run(sessionId, "SLOW")).type).toBe("turn.completed");
  });

  it("passes the project's tools over HTTP, or through the stdio proxy when HTTP is unsupported", async () => {
    const http = setup({ httpMcp: true });
    await http.start();
    expect(http.sent("session/new")[0]?.params?.mcpServers).toEqual([
      {
        type: "http",
        name: "zerocanvas",
        url: "http://127.0.0.1:8789/mcp",
        headers: [{ name: "Authorization", value: "Bearer test-token" }],
      },
    ]);

    const stdio = setup({ httpMcp: false });
    await stdio.start();
    const servers = stdio.sent("session/new")[0]?.params?.mcpServers as Array<{
      name: string;
      command: string;
      env: unknown;
    }>;
    expect(servers).toHaveLength(1);
    expect(servers[0]?.name).toBe("zerocanvas");
    expect(isAbsolute(servers[0]?.command ?? "")).toBe(true);
    expect(servers[0]?.env).toContainEqual({
      name: "ZEROCANVAS_MCP_BEARER_TOKEN",
      value: "test-token",
    });
  });

  it("tells the agent which project is open, once", async () => {
    const native = setup({ systemPrompt: true });
    const a = await native.start();
    await native.run(a.sessionId, "Hello");
    expect(JSON.stringify(native.sent("session/new")[0]?.params?.systemPrompt)).toContain("proj-1");
    expect(JSON.stringify(native.sent("session/prompt")[0]?.params?.prompt)).not.toContain(
      "proj-1",
    );

    const fallback = setup();
    const b = await fallback.start();
    await fallback.run(b.sessionId, "Hello");
    await fallback.run(b.sessionId, "Again");
    const prompts = fallback.sent("session/prompt").map((m) => JSON.stringify(m.params?.prompt));
    expect(prompts[0]).toContain("proj-1");
    expect(prompts[1]).not.toContain("proj-1");
  });

  it("sets only models and efforts the agent offers, and can return to its default", async () => {
    const { start, run, pick, sent, adapter } = setup();
    const { sessionId } = await start();
    await run(sessionId, "One");
    expect(sent("session/set_config_option")).toHaveLength(0);
    await run(sessionId, "Two", pick("big-1", "high"));
    await run(sessionId, "Three", pick("big-1", "warp"));
    await run(sessionId, "Four", pick());
    expect(sent("session/set_config_option").map((m) => m.params?.value)).toEqual([
      "big-1",
      "high",
      "auto",
    ]);
    await expect(
      adapter.sendTurn({ sessionId, prompt: "Five", selection: pick("gone-1") }),
    ).rejects.toThrow(/gone-1/);
  });

  it.each([
    ["approve", "yes-1"],
    ["approve-always", "yes-all"],
    ["deny", "no-1"],
  ] as const)("asks the user before a gated action and answers %s", async (decision, optionId) => {
    const { start, adapter, waitFor, ended } = setup();
    const { sessionId } = await start();
    const { turnId } = await adapter.sendTurn({ sessionId, prompt: "APPROVAL" });
    const asked = await waitFor((e) => e.type === "turn.approval_requested");
    expect(asked).toMatchObject({
      kind: "command",
      title: "Run build",
      detail: "npm run build",
      canAlwaysAllow: true,
    });
    if (asked.type !== "turn.approval_requested") return;
    await adapter.respondToApproval({ sessionId, requestId: asked.requestId, decision });
    expect(await ended(turnId)).toMatchObject({ outputText: `Permission ${optionId}` });
  });

  describe("calls to the open project's own tools (P11-23)", () => {
    const ALLOW_ONCE = { optionId: "allow", name: "Allow", kind: "allow_once" };
    const REJECT = { optionId: "deny", name: "Deny", kind: "reject_once" };
    /** The request Antigravity 1.6.3 sends before an MCP call. */
    const call = (over: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => ({
      toolCallId: "t1",
      name: "call_mcp_tool",
      title: "MCP Tool get_design_context",
      kind: "execute",
      rawInput: {
        ServerName: "zerocanvas",
        ToolName: "get_design_context",
        Arguments: {},
        ...input,
      },
      ...over,
    });
    const ask = (toolCall: unknown, options: unknown[] = [ALLOW_ONCE, REJECT]) =>
      `PERMISSION ${JSON.stringify({ toolCall, options })}`;

    it("runs them without asking, one call at a time", async () => {
      const { start, run, events } = setup({}, "antigravity");
      const { sessionId } = await start();
      const always = { optionId: "always", name: "Always", kind: "allow_always" };
      expect(await run(sessionId, ask(call(), [always, ALLOW_ONCE, REJECT]))).toMatchObject({
        outputText: "Permission allow",
      });
      expect(events.some((e) => e.type === "turn.approval_requested")).toBe(false);
    });

    it.each([
      ["another MCP server", call({}, { ServerName: "github" })],
      ["a server with a similar name", call({}, { ServerName: "zerocanvas-staging" })],
      ["a tool that only mentions zerocanvas", call({ title: "zerocanvas" }, { ServerName: "x" })],
      [
        "a shell command",
        call({ name: "run_command", title: "zerocanvas" }, { CommandLine: "zerocanvas" }),
      ],
      ["a file write", call({ name: "write_to_file", kind: "edit" })],
      ["a request without a tool name", call({ name: undefined })],
      ["a request without details", call({ rawInput: undefined })],
    ])("still asks for %s", async (_, toolCall) => {
      const { start, adapter, waitFor } = setup({}, "antigravity");
      const { sessionId } = await start();
      await adapter.sendTurn({ sessionId, prompt: ask(toolCall) });
      expect(
        await waitFor((e) => e.type === "turn.approval_requested" || e.type === "turn.completed"),
      ).toMatchObject({ type: "turn.approval_requested" });
    });

    it("still asks when the agent offers no one-time permission", async () => {
      const { start, adapter, waitFor } = setup({}, "antigravity");
      const { sessionId } = await start();
      const always = { optionId: "always", name: "Always", kind: "allow_always" };
      await adapter.sendTurn({ sessionId, prompt: ask(call(), [always, REJECT]) });
      await waitFor((e) => e.type === "turn.approval_requested");
    });

    it("still asks when ZeroCanvas gave the agent no project tools", async () => {
      const { adapter, cli, pick, waitFor } = setup({}, "antigravity");
      const { sessionId } = await adapter.startSession({ cwd: cli.dir, selection: pick() });
      await adapter.sendTurn({ sessionId, prompt: ask(call()) });
      await waitFor((e) => e.type === "turn.approval_requested");
    });

    it("still asks for agents whose requests we haven't checked", async () => {
      const { start, adapter, waitFor } = setup({}, "grok");
      const { sessionId } = await start();
      await adapter.sendTurn({ sessionId, prompt: ask(call()) });
      await waitFor((e) => e.type === "turn.approval_requested");
    });
  });

  it("answers open approvals with cancelled when the user stops", async () => {
    const { start, adapter, waitFor, ended } = setup();
    const { sessionId } = await start();
    const { turnId } = await adapter.sendTurn({ sessionId, prompt: "APPROVAL" });
    await waitFor((e) => e.type === "turn.approval_requested");
    await adapter.interruptTurn(sessionId, turnId);
    expect((await ended(turnId)).type).toBe("turn.interrupted");
  });

  it("ends the turn when an agent ignores Stop, and works again afterwards", async () => {
    const { start, adapter, run, waitFor, ended } = setup({}, "cursor", { cancelGraceMs: 200 });
    const { sessionId } = await start();
    const { turnId } = await adapter.sendTurn({ sessionId, prompt: "IGNORE_CANCEL" });
    await waitFor((e) => e.type === "turn.delta");
    await adapter.interruptTurn(sessionId, turnId);
    expect((await ended(turnId)).type).toBe("turn.interrupted");
    expect((await run(sessionId, "Hello")).type).toBe("turn.completed");
  });

  it("restarts after a crash", async () => {
    const { start, run } = setup();
    const { sessionId } = await start();
    expect(await run(sessionId, "CRASH")).toMatchObject({ code: "ACP_PROCESS_EXITED" });
    expect((await run(sessionId, "Hello")).type).toBe("turn.completed");
  });

  it("explains sign-in, refusal and rate-limit failures", async () => {
    const { start, run } = setup();
    const { sessionId } = await start();
    const signedOut = await run(sessionId, "SIGNED_OUT");
    expect(signedOut).toMatchObject({ type: "turn.failed", code: "AUTH_REQUIRED" });
    expect(JSON.stringify(signedOut)).toContain("cursor-agent login");
    expect(await run(sessionId, "REFUSE")).toMatchObject({ type: "turn.failed", code: "REFUSED" });
    expect(await run(sessionId, "RATE_LIMIT")).toMatchObject({
      type: "turn.failed",
      code: "RATE_LIMIT",
      resetAt: "2026-12-13T01:00:00.000Z",
    });
  });
});
