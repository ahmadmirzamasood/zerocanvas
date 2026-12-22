import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_PROVIDERS, type ProviderRuntimeEvent } from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProviderAdapter } from "./acp-adapter.ts";
import { ProviderRegistry } from "./registry.ts";

const tempDirs: string[] = [];

function createFakeAcpCli(): string {
  const dir = mkdtempSync(join(tmpdir(), "zc-fake-acp-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-acp.mjs");
  const script = `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePromptId = null;
let cancelTimer = null;
let sessionMcpServers = [];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, serverInfo: { name: "fake-acp" } } });
    return;
  }

  if (msg.method === "session/new") {
    sessionMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-remote-1" } });
    return;
  }

  if (msg.method === "session/cancel") {
    if (cancelTimer) {
      clearTimeout(cancelTimer);
      cancelTimer = null;
    }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    if (promptText.includes("RATE_LIMIT")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32029,
          message: "Rate limit exceeded",
          data: { code: "RATE_LIMIT", resetAt: "2026-12-13T01:00:00.000Z" },
        },
      });
      return;
    }
    if (promptText.includes("SLOW_CANCEL")) {
      activePromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Working..." } } },
      });
      cancelTimer = setTimeout(() => {
        if (activePromptId === msg.id) {
          activePromptId = null;
          send({ jsonrpc: "2.0", id: msg.id, result: { outputText: "Done late" } });
        }
      }, 5000);
      return;
    }
    if (promptText.includes("NEED_APPROVAL")) {
      activePromptId = msg.id;
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: { kind: "tool", title: "Run build", detail: "npm run build" },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "Thinking..." } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", title: "zerocanvas.insert_nodes", status: "completed", summary: "Inserted hero" } },
    });
    const names = sessionMcpServers.map((s) => s.name).join(",");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Hello from ACP (" + names + ")" } } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        outputText: "Hello from ACP (" + names + ")",
        usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.002 },
      },
    });
    return;
  }

  // Response to our permission request
  if (msg.id === "perm-1" && activePromptId !== null) {
    const id = activePromptId;
    activePromptId = null;
    const outcome = msg.result?.outcome ?? "denied";
    send({ jsonrpc: "2.0", id, result: { outputText: "Permission " + outcome } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");

  if (process.platform === "win32") {
    const cmdPath = join(dir, "fake-acp.cmd");
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = join(dir, "fake-acp.sh");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

function waitForEvent(
  events: ProviderRuntimeEvent[],
  predicate: (event: ProviderRuntimeEvent) => boolean,
  timeoutMs = 5_000,
): Promise<ProviderRuntimeEvent> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for ACP event."));
      }
    }, 20);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("AcpProviderAdapter & shared ACP family", () => {
  it("registers all 6 ACP providers in ProviderRegistry by default", () => {
    const registry = new ProviderRegistry();
    for (const provider of ACP_PROVIDERS) {
      const adapter = registry.getAdapter(provider);
      expect(adapter).not.toBeNull();
      expect(adapter?.provider).toBe(provider);
      expect(adapter?.capabilities.supportsModelSwitch).toBe(true);
    }
  });

  it("streams turns, MCP servers, approvals, rate-limit resetAt, and cancellation over AcpSessionRuntime", async () => {
    const binaryPath = createFakeAcpCli();
    const adapter = new AcpProviderAdapter({
      provider: "cursor",
      defaultConfig: { binaryPath },
    });
    const events: ProviderRuntimeEvent[] = [];
    adapter.subscribe((event) => {
      events.push(event);
    });

    try {
      const session = await adapter.startSession({
        cwd: process.cwd(),
        selection: { provider: "cursor", model: "cursor-composer" },
        projectId: "proj-1",
        mcpInjection: {
          name: "zerocanvas",
          transport: "http",
          url: "http://127.0.0.1:8789/mcp",
          bearerToken: "test-token",
          projectId: "proj-1",
        },
        extraMcpServers: [
          { name: "figma", transport: "http", url: "https://mcp.figma.example/mcp" },
        ],
      });

      expect(session.status).toBe("idle");
      expect(session.mcpInjected).toBe(true);

      // 1. Standard turn with thinking, tool call, assistant delta, and usage.
      const { turnId } = await adapter.sendTurn({
        sessionId: session.sessionId,
        prompt: "Build hero section",
      });
      const completed = await waitForEvent(
        events,
        (e) => e.type === "turn.completed" && e.turnId === turnId,
      );
      expect(completed.type).toBe("turn.completed");
      if (completed.type === "turn.completed") {
        expect(completed.outputText).toBe("Hello from ACP (zerocanvas,figma)");
        expect(completed.usage?.inputTokens).toBe(120);
        expect(completed.usage?.outputTokens).toBe(45);
      }
      expect(
        events.some((e) => e.type === "turn.tool" && e.toolName === "zerocanvas.insert_nodes"),
      ).toBe(true);
      expect(events.some((e) => e.type === "turn.delta" && e.channel === "thinking")).toBe(true);

      // 2. Approval request + response round-trip.
      const approvalTurn = await adapter.sendTurn({
        sessionId: session.sessionId,
        prompt: "NEED_APPROVAL",
      });
      const approvalReq = await waitForEvent(
        events,
        (e) => e.type === "turn.approval_requested" && e.turnId === approvalTurn.turnId,
      );
      if (approvalReq.type === "turn.approval_requested") {
        await adapter.respondToApproval({
          sessionId: session.sessionId,
          requestId: approvalReq.requestId,
          decision: "approve",
        });
      }
      const approvalDone = await waitForEvent(
        events,
        (e) => e.type === "turn.completed" && e.turnId === approvalTurn.turnId,
      );
      if (approvalDone.type === "turn.completed") {
        expect(approvalDone.outputText).toBe("Permission approved");
      }

      // 3. Rate-limit error with resetAt.
      const rlTurn = await adapter.sendTurn({
        sessionId: session.sessionId,
        prompt: "RATE_LIMIT",
      });
      const failed = await waitForEvent(
        events,
        (e) => e.type === "turn.failed" && e.turnId === rlTurn.turnId,
      );
      if (failed.type === "turn.failed") {
        expect(failed.code).toBe("RATE_LIMIT");
        expect(failed.resetAt).toBe("2026-12-13T01:00:00.000Z");
      }

      // 4. Cancellation via session/cancel.
      const cancelTurn = await adapter.sendTurn({
        sessionId: session.sessionId,
        prompt: "SLOW_CANCEL",
      });
      await waitForEvent(events, (e) => e.type === "turn.delta" && e.turnId === cancelTurn.turnId);
      await adapter.interruptTurn(session.sessionId, cancelTurn.turnId);
      const interrupted = await waitForEvent(
        events,
        (e) => e.type === "turn.interrupted" && e.turnId === cancelTurn.turnId,
      );
      expect(interrupted.type).toBe("turn.interrupted");

      await adapter.stopSession(session.sessionId);
      expect(adapter.inspectSession(session.sessionId)?.status).toBe("stopped");
    } finally {
      await adapter.stopAll();
    }
  });
});
