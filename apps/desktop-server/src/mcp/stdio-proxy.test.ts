import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./oauth.ts";
import { extractSseDataLines, McpStdioProxy } from "./stdio-proxy.ts";

describe("McpStdioProxy", () => {
  it("extracts JSON-RPC lines from SSE payloads", () => {
    const body = [
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}',
      "",
    ].join("\n");
    expect(extractSseDataLines(body)).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
      '{"jsonrpc":"2.0","id":2,"result":{"ok":true}}',
    ]);
  });

  it("forwards stdio JSON-RPC to Streamable HTTP with bearer auth, SSE unpacking, and session tracking", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const seenHeaders: Array<Record<string, string>> = [];

    const fakeFetch: FetchLike = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };

      if (body.method === "initialize") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } })}\n\n`,
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "mcp-session-id": "mcp-sess-99",
            },
          },
        );
      }

      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }

      if (body.method === "tools/call") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "Inserted 1 node." }] },
        });
      }

      return new Response("Unauthorized", { status: 401 });
    };

    const outChunks: string[] = [];
    output.on("data", (c: Buffer) => outChunks.push(c.toString("utf8")));

    const proxy = new McpStdioProxy({
      targetUrl: "https://mcp.zerocanvas.app/mcp",
      bearerToken: "secret-bearer-token-xyz",
      input,
      output,
      fetchImpl: fakeFetch,
    });
    const done = proxy.start();

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "forbidden" })}\n`);
    input.end();

    await done;

    expect(seenHeaders[0]?.authorization).toBe("Bearer secret-bearer-token-xyz");
    expect(seenHeaders[1]?.["mcp-session-id"]).toBe("mcp-sess-99");
    expect(seenHeaders[2]?.["mcp-session-id"]).toBe("mcp-sess-99");

    const lines = outChunks
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26" } });
    expect(lines[1]).toMatchObject({
      id: 2,
      result: { content: [{ type: "text", text: "Inserted 1 node." }] },
    });
    expect(lines[2]).toMatchObject({
      id: 3,
      error: { code: -32001 },
    });
  });
});
