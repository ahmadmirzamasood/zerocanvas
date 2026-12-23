/**
 * Newline-delimited JSON-RPC 2.0 connection to a local agent CLI running in Agent Client Protocol
 * mode, plus the ACP v1 start-up handshake (`docs/engineering/DESKTOP_AGENTS.md §3.3`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import type { AcpProvider } from "@zerocanvas/protocol";
import { buildSpawnTarget } from "./probe.ts";
import { terminateProcessTree } from "./process-tree.ts";

export const ACP_AUTH_REQUIRED = -32000;
const METHOD_NOT_FOUND = -32601;

export type JsonObject = Record<string, unknown>;

export function asRecord(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export function asRecords(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asRecord).filter((item) => item !== null) : [];
}

export function asText(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > 0 ? text : undefined;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data: JsonObject | null;

  constructor(message: string, code: number, data: JsonObject | null) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export type AcpLaunch = {
  provider: AcpProvider;
  binaryPath: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
};

export type AcpConnectionHandlers = {
  /** Return false when the method is unknown, to answer "method not found". */
  onRequest?: (id: string | number, method: string, params: JsonObject | null) => boolean;
  onNotification?: (method: string, params: JsonObject | null) => void;
  onExit?: (reason: string) => void;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export class AcpConnection {
  private readonly child: ChildProcess;
  private readonly handlers: AcpConnectionHandlers;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private closedReason: string | null = null;

  constructor(launch: AcpLaunch, handlers: AcpConnectionHandlers = {}) {
    this.handlers = handlers;
    const env = launch.env ?? process.env;
    const target = buildSpawnTarget(launch.binaryPath, launch.args, process.platform, env);
    const child = spawn(target.command, target.args, {
      cwd: launch.cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // Decoding per stream, not per chunk, keeps characters that straddle two chunks intact.
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.read(chunk));
    // Unread stderr fills its pipe and blocks the agent. It may hold prompts, so it isn't logged.
    child.stderr?.resume();
    // A write that races the agent's exit; the exit handler reports it.
    child.stdin?.on("error", () => {});
    child.once("error", (err) => this.end(`The agent could not be started: ${err.message}`));
    child.once("exit", (code, signal) =>
      this.end(`The agent stopped unexpectedly (${signal ?? `exit code ${code ?? "unknown"}`}).`),
    );
  }

  get isClosed(): boolean {
    return this.closedReason !== null;
  }

  /** Pass `null` as the timeout for requests that last as long as the agent works. */
  request(method: string, params: JsonObject, timeoutMs: number | null): Promise<unknown> {
    if (this.closedReason) return Promise.reject(new Error(this.closedReason));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: PendingRequest = { resolve, reject };
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`The agent did not answer "${method}" within ${timeoutMs / 1000} s.`));
        }, timeoutMs);
        entry.timer.unref();
      }
      this.pending.set(id, entry);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: JsonObject): void {
    this.write({ method, params });
  }

  respond(id: string | number, result: JsonObject): void {
    this.write({ id, result });
  }

  async close(): Promise<void> {
    this.end("The agent session was closed.", false);
    const terminated = terminateProcessTree(this.child);
    this.child.stdin?.end();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    await terminated;
  }

  private write(message: JsonObject): void {
    if (this.closedReason) return;
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, "utf8");
  }

  private end(reason: string, unexpected = true): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    if (unexpected) this.handlers.onExit?.(reason);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let message: JsonObject | null;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!message) return;
    const { id, method } = message;

    if (typeof method !== "string") {
      const entry = typeof id === "number" ? this.pending.get(id) : undefined;
      if (!entry) return;
      this.pending.delete(id as number);
      clearTimeout(entry.timer);
      const error = asRecord(message.error);
      if (!error) {
        entry.resolve(message.result);
        return;
      }
      entry.reject(
        new AcpRpcError(
          asText(error.message) ?? "The agent reported an error.",
          typeof error.code === "number" ? error.code : 0,
          asRecord(error.data),
        ),
      );
      return;
    }

    const params = asRecord(message.params);
    if (typeof id !== "number" && typeof id !== "string") {
      this.handlers.onNotification?.(method, params);
    } else if (!this.handlers.onRequest?.(id, method, params)) {
      this.write({ id, error: { code: METHOD_NOT_FOUND, message: `Unsupported: ${method}` } });
    }
  }
}

export type AcpAgentInfo = {
  httpMcp: boolean;
  systemPrompt: boolean;
  deleteSession: boolean;
  authStatus: boolean;
};

/** Runs ACP `initialize`, then selects Grok's saved credentials, which it requires every time. */
export async function initializeAcpAgent(
  connection: AcpConnection,
  launch: AcpLaunch,
  timeoutMs: number,
): Promise<AcpAgentInfo> {
  const result = asRecord(
    await connection.request(
      "initialize",
      {
        protocolVersion: 1,
        // The site lives behind the MCP tools, so agents get no file or terminal access through us.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "zerocanvas-desktop", title: "ZeroCanvas", version: "1.0.0" },
      },
      timeoutMs,
    ),
  );

  if (launch.provider === "grok") {
    const offered = new Set(asRecords(result?.authMethods).map((method) => method.id));
    const hasKey = Boolean((launch.env ?? process.env).XAI_API_KEY);
    const methodId =
      hasKey && offered.has("xai.api_key")
        ? "xai.api_key"
        : offered.has("cached_token")
          ? "cached_token"
          : null;
    if (methodId) {
      await connection.request("authenticate", { methodId, _meta: { headless: true } }, timeoutMs);
    }
  }

  const capabilities = asRecord(result?.agentCapabilities);
  const session = asRecord(capabilities?.sessionCapabilities);
  return {
    httpMcp: asRecord(capabilities?.mcpCapabilities)?.http === true,
    systemPrompt: Boolean(session?.systemPrompt),
    deleteSession: Boolean(session?.delete),
    authStatus: Boolean(asRecord(capabilities?.auth)?.status),
  };
}
