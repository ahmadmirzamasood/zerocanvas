/**
 * Authenticated local stdio-to-Streamable-HTTP MCP proxy (P11-5, `DESKTOP_AGENTS.md §5.1`).
 *
 * For local agent CLIs that only speak stdio MCP, this proxy reads newline-delimited JSON-RPC 2.0
 * messages from stdin, forwards each request over HTTP POST with `Authorization: Bearer <token>`
 * (and tracks `Mcp-Session-Id`), unpacks JSON or Server-Sent Events (`text/event-stream`) replies,
 * and writes each JSON-RPC message back to stdout.
 */
import type { Readable, Writable } from "node:stream";
import type { FetchLike } from "./oauth.ts";

export type McpStdioProxyOptions = {
  targetUrl: string;
  bearerToken: string;
  input: Readable;
  output: Writable;
  fetchImpl?: FetchLike;
};

type JsonRpcRequestLike = {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
};

function parseJsonRpcRequest(line: string): JsonRpcRequestLike | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as JsonRpcRequestLike;
  } catch {
    return null;
  }
}

/** Extracts JSON-RPC payloads from an SSE (`text/event-stream`) body. */
export function extractSseDataLines(sseBody: string): string[] {
  const messages: string[] = [];
  const blocks = sseBody.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join("\n").trim();
      if (joined.length > 0 && joined !== "[DONE]") {
        messages.push(joined);
      }
    }
  }
  return messages;
}

export class McpStdioProxy {
  private readonly targetUrl: string;
  private readonly bearerToken: string;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly fetchImpl: FetchLike;
  private sessionId: string | null = null;
  private buffer = "";
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: McpStdioProxyOptions) {
    this.targetUrl = options.targetUrl;
    this.bearerToken = options.bearerToken;
    this.input = options.input;
    this.output = options.output;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      const onData = (chunk: Buffer | string) => {
        if (this.closed) return;
        this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl = this.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (line.length > 0) {
            this.chain = this.chain.then(() => this.handleLine(line));
          }
          nl = this.buffer.indexOf("\n");
        }
      };

      const onEnd = () => {
        const remainder = this.buffer.trim();
        this.buffer = "";
        if (remainder.length > 0) {
          this.chain = this.chain.then(() => this.handleLine(remainder));
        }
        void this.chain.finally(() => {
          this.closed = true;
          resolve();
        });
      };

      this.input.on("data", onData);
      this.input.once("end", onEnd);
      this.input.once("close", onEnd);
    });
  }

  private writeJsonLine(payload: unknown): void {
    if (this.closed || this.output.writableEnded) return;
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private writeRawLine(line: string): void {
    if (this.closed || this.output.writableEnded) return;
    this.output.write(`${line.replace(/\r?\n/g, " ")}\n`);
  }

  private async handleLine(line: string): Promise<void> {
    const req = parseJsonRpcRequest(line);
    if (!req) {
      this.writeJsonLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: expected a JSON-RPC object." },
      });
      return;
    }

    const hasId = req.id !== undefined;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.bearerToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.targetUrl, {
        method: "POST",
        headers,
        body: line,
      });
    } catch (err) {
      if (hasId) {
        this.writeJsonLine({
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : "Failed to reach ZeroCanvas MCP server.",
          },
        });
      }
      return;
    }

    const nextSessionId = res.headers.get("mcp-session-id");
    if (nextSessionId) {
      this.sessionId = nextSessionId;
    }

    if (res.status === 202 || res.status === 204) {
      return;
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await res.text();

    if (!res.ok) {
      if (hasId) {
        this.writeJsonLine({
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: {
            code: res.status === 401 || res.status === 403 ? -32001 : -32000,
            message: `ZeroCanvas MCP returned HTTP ${res.status}: ${text.slice(0, 300)}`,
          },
        });
      }
      return;
    }

    if (contentType.includes("text/event-stream")) {
      for (const data of extractSseDataLines(text)) {
        this.writeRawLine(data);
      }
      return;
    }

    const trimmed = text.trim();
    if (trimmed.length > 0) {
      this.writeRawLine(trimmed);
    }
  }
}
