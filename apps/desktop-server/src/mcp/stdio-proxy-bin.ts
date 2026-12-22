/**
 * Standalone stdio MCP proxy binary entrypoint (`apps/desktop-server`).
 *
 * Reads `ZEROCANVAS_MCP_TARGET_URL` and `ZEROCANVAS_MCP_BEARER_TOKEN` from the environment
 * (never command-line arguments) so bearer secrets never appear in process listings.
 */
import { McpStdioProxy } from "./stdio-proxy.ts";

const targetUrl = process.env.ZEROCANVAS_MCP_TARGET_URL?.trim() ?? "";
const bearerToken = process.env.ZEROCANVAS_MCP_BEARER_TOKEN?.trim() ?? "";

if (!targetUrl || !bearerToken) {
  process.stderr.write(
    "Missing ZEROCANVAS_MCP_TARGET_URL or ZEROCANVAS_MCP_BEARER_TOKEN environment variable.\n",
  );
  process.exit(1);
}

const proxy = new McpStdioProxy({
  targetUrl,
  bearerToken,
  input: process.stdin,
  output: process.stdout,
});

await proxy.start();
