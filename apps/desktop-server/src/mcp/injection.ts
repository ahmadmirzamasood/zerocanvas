/**
 * Builds project-scoped `zerocanvas` MCP server injection payloads for local agent CLIs
 * (P11-5, `docs/engineering/DESKTOP_AGENTS.md §5.1`).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type McpInjectionTransport, ZEROCANVAS_MCP_SERVER_NAME } from "@zerocanvas/protocol";
import type { McpServerInjection } from "../providers/types.ts";

/**
 * Resolves the local stdio MCP proxy script path for both bundled (`dist/mcp-stdio-proxy.mjs`)
 * and source (`src/mcp/stdio-proxy-bin.ts`) execution.
 */
export function resolveStdioProxyScriptPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, "mcp-stdio-proxy.mjs"),
    join(currentDir, "stdio-proxy-bin.ts"),
    join(currentDir, "..", "..", "dist", "mcp-stdio-proxy.mjs"),
    join(currentDir, "..", "mcp", "stdio-proxy-bin.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return join(currentDir, "stdio-proxy-bin.ts");
}

export function buildZeroCanvasMcpInjection(input: {
  transport: McpInjectionTransport;
  projectId: string;
  targetUrl: string;
  bearerToken: string;
  proxyScriptPath?: string;
}): McpServerInjection {
  if (input.transport === "http") {
    return {
      name: ZEROCANVAS_MCP_SERVER_NAME,
      transport: "http",
      url: input.targetUrl,
      bearerToken: input.bearerToken,
      projectId: input.projectId,
    };
  }

  return {
    name: ZEROCANVAS_MCP_SERVER_NAME,
    transport: "stdio",
    command: process.execPath,
    args: [input.proxyScriptPath ?? resolveStdioProxyScriptPath()],
    env: {
      ZEROCANVAS_MCP_TARGET_URL: input.targetUrl,
      ZEROCANVAS_MCP_BEARER_TOKEN: input.bearerToken,
    },
    projectId: input.projectId,
  };
}

/** Claude Code `--mcp-config` JSON structure for the injected `zerocanvas` MCP server. */
export function formatClaudeMcpConfig(injection: McpServerInjection): {
  mcpServers: Record<string, Record<string, unknown>>;
} {
  if (injection.transport === "http") {
    return {
      mcpServers: {
        [injection.name]: {
          type: "http",
          url: injection.url,
          headers: {
            Authorization: `Bearer ${injection.bearerToken}`,
          },
        },
      },
    };
  }

  return {
    mcpServers: {
      [injection.name]: {
        type: "stdio",
        command: injection.command,
        args: injection.args,
        env: injection.env,
      },
    },
  };
}

/**
 * Codex CLI `-c` overrides and child environment variables for the injected `zerocanvas` MCP
 * server. Bearer tokens are always passed via `env`, never on the command line.
 */
export function formatCodexMcpArgs(injection: McpServerInjection): {
  args: string[];
  env: Record<string, string>;
} {
  if (injection.transport === "http") {
    return {
      args: [
        "-c",
        `mcp_servers.${injection.name}.url=${JSON.stringify(injection.url)}`,
        "-c",
        `mcp_servers.${injection.name}.bearer_token_env_var="ZEROCANVAS_MCP_BEARER_TOKEN"`,
      ],
      env: {
        ZEROCANVAS_MCP_BEARER_TOKEN: injection.bearerToken,
      },
    };
  }

  return {
    args: [
      "-c",
      `mcp_servers.${injection.name}.command=${JSON.stringify(injection.command)}`,
      "-c",
      `mcp_servers.${injection.name}.args=${JSON.stringify(injection.args)}`,
      "-c",
      `mcp_servers.${injection.name}.env_vars=${JSON.stringify(Object.keys(injection.env))}`,
    ],
    env: { ...injection.env },
  };
}
