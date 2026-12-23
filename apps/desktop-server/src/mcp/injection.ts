/**
 * Builds project-scoped `zerocanvas` MCP server injection payloads for local agent CLIs
 * (P11-5, `docs/engineering/DESKTOP_AGENTS.md §5.1`).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type McpInjectionTransport, ZEROCANVAS_MCP_SERVER_NAME } from "@zerocanvas/protocol";
import type { ExternalMcpServerDescriptor, McpServerInjection } from "../providers/types.ts";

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
      // `process.execPath` is the Electron binary in the desktop app; without this it opens a window.
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
    projectId: input.projectId,
  };
}

/**
 * Tells a local agent that "the page" means the open ZeroCanvas project. Without it, coding agents
 * look for source files in their empty working folder. Passed as an argument, so it stays on one
 * line without quotes or characters that `cmd.exe` shims reinterpret.
 */
export function projectInstructions(projectId: string): string {
  return [
    `You are working inside ZeroCanvas, a visual website builder, on the project with projectId ${projectId}.`,
    "Requests about the site, its pages, layers, text or styles mean that project, not files on disk.",
    `Read and edit it only with the ${ZEROCANVAS_MCP_SERVER_NAME} MCP tools, passing that projectId, and start with get_design_context.`,
    "The working directory is an empty scratch folder with no site code in it.",
    "The user sees edits live on the canvas, so reply with a short summary of what changed.",
  ].join(" ");
}

type ClaudeMcpServer =
  | { type: "http"; url: string; headers?: Record<string, string> }
  | {
      type: "stdio";
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
    };

/** Claude Code `--mcp-config` JSON: the project's MCP server plus the user's desktop connectors. */
export function formatClaudeMcpConfig(
  injection: McpServerInjection,
  extraMcpServers: readonly ExternalMcpServerDescriptor[] = [],
): { mcpServers: Record<string, ClaudeMcpServer> } {
  const mcpServers: Record<string, ClaudeMcpServer> = {
    [injection.name]:
      injection.transport === "http"
        ? {
            type: "http",
            url: injection.url,
            headers: { Authorization: `Bearer ${injection.bearerToken}` },
          }
        : {
            type: "stdio",
            command: injection.command,
            args: [...injection.args],
            env: { ...injection.env },
          },
  };
  for (const { name, transport, ...server } of extraMcpServers) {
    mcpServers[name] = { type: transport, ...server } as ClaudeMcpServer;
  }
  return { mcpServers };
}

/**
 * Codex CLI `-c` overrides and child environment variables for the injected `zerocanvas` MCP
 * server. Bearer tokens are always passed via `env`, never on the command line.
 */
export function formatCodexMcpArgs(injection: McpServerInjection): {
  args: string[];
  env: Record<string, string>;
} {
  // `exec` runs without anyone to approve tool calls; these tools are limited to the open project.
  const approve = ["-c", `mcp_servers.${injection.name}.default_tools_approval_mode="approve"`];
  if (injection.transport === "http") {
    return {
      args: [
        ...approve,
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
      ...approve,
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
