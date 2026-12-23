import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_WS_PROTOCOL,
  type DesktopProvidersSnapshot,
  type DesktopWsServerMessage,
  desktopProvidersSnapshotSchema,
  desktopWsServerMessageSchema,
  type ProviderRuntimeEvent,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createDesktopServer } from "../server.ts";
import { ProviderRegistry } from "./registry.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows when a sandboxed grandchild exits asynchronously.
    }
  }
});

function createFakeCli(dir: string, name: string, scriptBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, scriptBody, "utf8");

  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }

  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

const FAKE_CLAUDE_SCRIPT = `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("claude 2.5.0");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, email: "alice@zerocanvas.app", apiKey: "sk-ant-do-not-leak-12345678" }));
  process.exit(0);
}
if (args[0] === "models" && args[1] === "--json") {
  console.log(JSON.stringify({
    models: [
      {
        slug: "claude-sonnet-5-live",
        label: "Claude Sonnet 5 Live",
        capabilities: {
          reasoningEffortLevels: [
            { value: "low", label: "Low" },
            { value: "high", label: "High", isDefault: true },
            { value: "ultrathink", label: "Ultrathink", controlSource: "prompt-prefix" },
          ],
          supportsFastMode: true,
          supportsThinkingToggle: true,
          promptInjectedEffortLevels: ["ultrathink"],
          contextWindowOptions: [],
        },
      },
    ],
  }));
  process.exit(0);
}

const { readFileSync } = await import("node:fs");
const prompt = readFileSync(0, "utf8");
const emit = (event) => console.log(JSON.stringify(event));
const text = (value) => emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } }, session_id: "claude-native-1", parent_tool_use_id: null });
emit({ type: "system", subtype: "init", session_id: "claude-native-1" });
if (prompt.includes("SIGNED_OUT")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate", session_id: "claude-native-1" });
  process.exit(1);
}
if (prompt.includes("SLEEP_FOREVER")) {
  text("working... pid=" + process.pid);
  setTimeout(() => process.exit(0), 20_000);
} else {
  const effortIdx = args.indexOf("--effort");
  const effort = effortIdx >= 0 ? args[effortIdx + 1] : "none";
  const resumeIdx = args.indexOf("--resume");
  const resumed = resumeIdx >= 0 ? " resumed=" + args[resumeIdx + 1] : "";
  const start = (content_block) => emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block }, session_id: "claude-native-1", parent_tool_use_id: null });
  start({ type: "thinking", thinking: "" });
  start({ type: "text", text: "" });
  text("Looking.");
  start({ type: "tool_use", id: "toolu_1", name: "mcp__zerocanvas__insert_nodes", input: {} });
  emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "mcp__zerocanvas__insert_nodes", input: {} }] }, parent_tool_use_id: null });
  emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] }, parent_tool_use_id: null });
  const reply = "effort=" + effort + " prompt=" + prompt + resumed;
  start({ type: "text", text: "" });
  text(reply);
  emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: "claude-native-1" });
}
`;

const FAKE_CODEX_SCRIPT = `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex 0.51.0");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_CODEX_AUTH === "1") {
    console.log("Logged in as bob@zerocanvas.app");
    process.exit(0);
  }
  console.log("Not logged in");
  process.exit(1);
}
if (args[0] === "models" && args[1] === "--json") {
  console.log(JSON.stringify([
    {
      slug: "gpt-6-astra-live",
      label: "GPT-6 Astra Live",
      capabilities: {
        reasoningEffortLevels: [
          { value: "medium", label: "Medium", isDefault: true },
          { value: "xhigh", label: "Extra High" },
        ],
        supportsFastMode: true,
        supportsThinkingToggle: false,
        promptInjectedEffortLevels: [],
        contextWindowOptions: [],
      },
    },
  ]));
  process.exit(0);
}
if (args[0] === "exec") {
  const { readFileSync } = await import("node:fs");
  const prompt = args.at(-1) === "-" ? readFileSync(0, "utf8") : "no stdin";
  const emit = (event) => console.log(JSON.stringify(event));
  emit({ type: "thread.started", thread_id: "codex-native-1" });
  emit({ type: "turn.started" });
  if (prompt.includes("RATE_LIMIT")) {
    emit({ type: "error", message: "Reconnecting... 1/5" });
    emit({ type: "turn.failed", error: { message: "Usage limit reached" }, resetAt: "2026-12-12T20:00:00.000Z" });
    process.exit(1);
  }
  const cIdx = args.indexOf("-c");
  const cfg = cIdx >= 0 ? args[cIdx + 1] : "none";
  const resumeIdx = args.indexOf("resume");
  const resumed = resumeIdx >= 0 ? " resumed=" + args[resumeIdx + 1] : "";
  emit({ type: "item.started", item: { id: "item_0", type: "mcp_tool_call", server: "zerocanvas", tool: "get_page_tree", status: "in_progress" } });
  emit({ type: "item.completed", item: { id: "item_0", type: "mcp_tool_call", server: "zerocanvas", tool: "get_page_tree", status: "completed" } });
  emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "cfg=" + cfg + " prompt=" + prompt + resumed } });
  emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
  process.exit(0);
}
process.exit(1);
`;

async function waitForEvent(
  events: ProviderRuntimeEvent[],
  predicate: (ev: ProviderRuntimeEvent) => boolean,
  timeoutMs = 2_500,
): Promise<ProviderRuntimeEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for event. Received: ${JSON.stringify(events)}`);
}

describe("ProviderRegistry & Claude Code / Codex adapters (fake CLI integration)", () => {
  it("detects installed/authed, installed/unauthed, and missing CLIs and merges runtime models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-adapters-detect-"));
    tempDirs.push(dir);

    createFakeCli(dir, "claude", FAKE_CLAUDE_SCRIPT);
    createFakeCli(dir, "codex", FAKE_CODEX_SCRIPT);

    const registry = new ProviderRegistry({
      env: { ...process.env, PATH: dir, Path: dir, FAKE_CODEX_AUTH: "0" },
      cacheFilePath: join(dir, "cache.json"),
    });

    const snapshot = await registry.refreshAll();
    expect(desktopProvidersSnapshotSchema.safeParse(snapshot).success).toBe(true);

    const byProvider = new Map(snapshot.providers.map((p) => [p.provider, p]));
    expect(byProvider.get("claudeAgent")?.installed).toBe(true);
    expect(byProvider.get("claudeAgent")?.authenticated).toBe(true);
    expect(byProvider.get("claudeAgent")?.accountLabel).toBe("alice@zerocanvas.app");
    expect(byProvider.get("codex")?.installed).toBe(true);
    expect(byProvider.get("codex")?.authenticated).toBe(false);
    expect(byProvider.get("cursor")?.installed).toBe(false);

    // Credentials never leak into the snapshot.
    expect(JSON.stringify(snapshot)).not.toContain("sk-ant-do-not-leak");

    // Claude runtime model discovery merged onto static catalog.
    const claudeSlugs = (snapshot.catalog.claudeAgent ?? []).map((m) => m.slug);
    expect(claudeSlugs).toContain("claude-sonnet-5");
    expect(claudeSlugs).toContain("claude-sonnet-5-live");

    // Unauthenticated Codex keeps static fallback without runtime discovery.
    const codexSlugs = (snapshot.catalog.codex ?? []).map((m) => m.slug);
    expect(codexSlugs).toContain("gpt-6-astra");
    expect(codexSlugs).not.toContain("gpt-6-astra-live");

    await registry.stopAll();
  });

  it("streams Claude Code and Codex turns, effort modes, rate-limit resetAt, and interrupts", {
    timeout: 20_000,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-adapters-stream-"));
    tempDirs.push(dir);

    createFakeCli(dir, "claude", FAKE_CLAUDE_SCRIPT);
    createFakeCli(dir, "codex", FAKE_CODEX_SCRIPT);

    const registry = new ProviderRegistry({
      env: { ...process.env, PATH: dir, Path: dir, FAKE_CODEX_AUTH: "1" },
    });
    const events: ProviderRuntimeEvent[] = [];
    registry.subscribe((ev) => {
      events.push(ev);
    });

    const claude = registry.getAdapter("claudeAgent");
    const codex = registry.getAdapter("codex");
    if (!claude || !codex) {
      throw new Error("Expected claudeAgent and codex adapters to be registered.");
    }

    // 1. Claude Code turn with prompt-prefix effort (`ultrathink`).
    const claudeSession = await claude.startSession({
      cwd: dir,
      selection: {
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        options: { effort: "ultrathink" },
      },
    });
    const t1 = await claude.sendTurn({
      sessionId: claudeSession.sessionId,
      prompt: "Design hero",
    });
    const c1 = await waitForEvent(
      events,
      (ev) => ev.type === "turn.completed" && ev.turnId === t1.turnId,
    );
    expect(c1.type === "turn.completed" && c1.outputText).toBe(
      "effort=none prompt=ultrathink: Design hero",
    );
    // Progress: thinking shows at once, a tool call shows when Claude starts writing it (once, not
    // again with the full message), and separate messages don't run together.
    const firstTurn = events.filter((ev) => "turnId" in ev && ev.turnId === t1.turnId);
    expect(firstTurn.find((ev) => ev.type === "turn.delta")).toMatchObject({ channel: "thinking" });
    expect(
      firstTurn.flatMap((ev) => (ev.type === "turn.tool" ? [`${ev.toolName} ${ev.status}`] : [])),
    ).toEqual(["insert_nodes started", "insert_nodes completed"]);
    const streamed = firstTurn.flatMap((ev) =>
      ev.type === "turn.delta" && ev.channel !== "thinking" ? [ev.text] : [],
    );
    expect(streamed.join("")).toMatch(/^Looking\.\n\neffort=/);
    expect(events.some((ev) => ev.type === "turn.tool" && ev.toolName === "insert_nodes")).toBe(
      true,
    );

    // The next turn resumes the same conversation, and prompts survive quotes, `&` and newlines.
    const followUp = await claude.sendTurn({
      sessionId: claudeSession.sessionId,
      prompt: 'Make it "bold" & blue\nthen stop',
    });
    const resumed = await waitForEvent(
      events,
      (ev) => ev.type === "turn.completed" && ev.turnId === followUp.turnId,
    );
    expect(resumed.type === "turn.completed" && resumed.outputText).toBe(
      'effort=none prompt=ultrathink: Make it "bold" & blue\nthen stop resumed=claude-native-1',
    );

    // 2. Claude Code turn with API effort (`high`) and interrupt on a long-running turn.
    const t2 = await claude.sendTurn({
      sessionId: claudeSession.sessionId,
      prompt: "SLEEP_FOREVER",
      selection: {
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        options: { effort: "high" },
      },
    });
    const working = await waitForEvent(
      events,
      (ev) => ev.type === "turn.delta" && ev.turnId === t2.turnId,
    );
    const agentPid = Number(
      /pid=(\d+)/.exec(working.type === "turn.delta" ? working.text : "")?.[1],
    );
    await claude.interruptTurn(claudeSession.sessionId, t2.turnId);
    const interrupted = await waitForEvent(
      events,
      (ev) => ev.type === "turn.interrupted" && ev.turnId === t2.turnId,
    );
    expect(interrupted.type).toBe("turn.interrupted");
    // The agent itself stops, not only the shell wrapper that launched it.
    expect(() => process.kill(agentPid, 0)).toThrow();

    // 3. Codex turn with reasoningEffort (`xhigh`) and rate-limit failure carrying `resetAt`.
    const codexSession = await codex.startSession({
      cwd: dir,
      selection: {
        provider: "codex",
        model: "gpt-6-astra",
        options: { reasoningEffort: "xhigh" },
      },
    });
    const t3 = await codex.sendTurn({
      sessionId: codexSession.sessionId,
      prompt: "Check layout",
    });
    const c3 = await waitForEvent(
      events,
      (ev) => ev.type === "turn.completed" && ev.turnId === t3.turnId,
    );
    expect(c3.type === "turn.completed" && c3.outputText).toBe(
      "cfg=model_reasoning_effort=xhigh prompt=Check layout",
    );

    const t4 = await codex.sendTurn({
      sessionId: codexSession.sessionId,
      prompt: "RATE_LIMIT",
    });
    const failed = await waitForEvent(
      events,
      (ev) => ev.type === "turn.failed" && ev.turnId === t4.turnId,
    );
    expect(failed.type === "turn.failed" && failed.resetAt).toBe("2026-12-12T20:00:00.000Z");

    // A failed first turn leaves no conversation to resume.
    const signedOut = await claude.startSession({
      cwd: dir,
      selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
    });
    const t5 = await claude.sendTurn({ sessionId: signedOut.sessionId, prompt: "SIGNED_OUT" });
    const authFailure = await waitForEvent(
      events,
      (ev) => ev.type === "turn.failed" && ev.turnId === t5.turnId,
    );
    expect(authFailure.type === "turn.failed" && authFailure.message).toBe(
      "Failed to authenticate",
    );
    const t6 = await claude.sendTurn({ sessionId: signedOut.sessionId, prompt: "Again" });
    const retried = await waitForEvent(
      events,
      (ev) => ev.type === "turn.completed" && ev.turnId === t6.turnId,
    );
    expect(retried.type === "turn.completed" && retried.outputText).toBe(
      "effort=none prompt=Again",
    );

    await registry.stopAll();
    expect(claude.inspectSession(claudeSession.sessionId)?.status).toBe("stopped");
  });

  it("exposes provider discovery and turn streaming over authenticated loopback HTTP and WS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-server-providers-"));
    tempDirs.push(dir);
    createFakeCli(dir, "claude", FAKE_CLAUDE_SCRIPT);
    createFakeCli(dir, "codex", FAKE_CODEX_SCRIPT);

    const token = "b".repeat(48);
    const origin = "http://localhost:3000";
    const registry = new ProviderRegistry({
      env: { ...process.env, PATH: dir, Path: dir, FAKE_CODEX_AUTH: "1" },
    });
    const server = await createDesktopServer({
      token,
      allowedOrigins: origin,
      registry,
    });

    try {
      const refreshRes = await fetch(`${server.httpUrl}/providers/refresh`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          origin,
        },
      });
      expect(refreshRes.status).toBe(200);
      const snapshot = (await refreshRes.json()) as DesktopProvidersSnapshot;
      expect(desktopProvidersSnapshotSchema.safeParse(snapshot).success).toBe(true);
      expect(snapshot.catalog.codex?.some((m) => m.slug === "gpt-6-astra-live")).toBe(true);

      const ws = new WebSocket(server.wsUrl, [DESKTOP_WS_PROTOCOL, token], {
        headers: { origin },
      });
      const wsMessages: DesktopWsServerMessage[] = [];
      ws.on("message", (raw) => {
        const parsed = desktopWsServerMessageSchema.parse(JSON.parse(raw.toString("utf8")));
        wsMessages.push(parsed);
      });

      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      ws.send(
        JSON.stringify({
          type: "session.start",
          id: "start-1",
          cwd: dir,
          selection: {
            provider: "claudeAgent",
            model: "claude-sonnet-5",
            options: { effort: "high" },
          },
        }),
      );

      const startDeadline = Date.now() + 5_000;
      let sessionId = "";
      while (Date.now() < startDeadline) {
        const ack = wsMessages.find((m) => m.type === "session.ack" && m.id === "start-1");
        if (ack && ack.type === "session.ack") {
          sessionId = ack.sessionId;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(sessionId.length).toBeGreaterThan(0);

      ws.send(
        JSON.stringify({
          type: "session.send_turn",
          id: "turn-1",
          sessionId,
          prompt: "Build pricing grid",
        }),
      );

      const turnDeadline = Date.now() + 5_000;
      let completedText = "";
      while (Date.now() < turnDeadline) {
        const done = wsMessages.find(
          (m) => m.type === "provider.event" && m.event.type === "turn.completed",
        );
        if (done && done.type === "provider.event" && done.event.type === "turn.completed") {
          completedText = done.event.outputText;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(completedText).toBe("effort=high prompt=Build pricing grid");

      ws.close();
    } finally {
      await server.close();
    }
  });
});
