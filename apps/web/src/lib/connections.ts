import type { McpConnectionView } from "@zerocanvas/protocol";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Which projects an MCP connection reaches, for Settings → Connections: by name where the grant
 * recorded its project ids, else the count older grants kept. Projects deleted since are counted.
 */
export function describeProjects(
  c: Pick<McpConnectionView, "projects" | "projectNames">,
): string | null {
  if (c.projectNames === null) return c.projects === null ? null : plural(c.projects, "project");
  const gone = Math.max(0, (c.projects ?? c.projectNames.length) - c.projectNames.length);
  const names = c.projectNames.join(", ");
  if (gone === 0) return names || "No projects";
  const deleted = plural(gone, "deleted project");
  return names ? `${names} and ${deleted}` : deleted;
}

export type ExternalAgentId =
  | "claude-code"
  | "cursor"
  | "chatgpt"
  | "antigravity"
  | "codex"
  | "vscode"
  | "claude-desktop"
  | "windsurf"
  | "other";

export type ExternalAgent = {
  id: ExternalAgentId;
  name: string;
  summary: string;
  kind: "cli" | "ide" | "desktop" | "generic";
  /** Substrings matched case-insensitively against OAuth client names to show a Connected badge. */
  matchNames: readonly string[];
};

export type ExternalAgentSetup = {
  deepLink?: { label: string; href: string };
  instruction: string;
  snippetLabel: string;
  snippet: string;
};

/** External MCP clients surfaced in Settings → Connections so users can connect from the app. */
export const EXTERNAL_AGENTS: readonly ExternalAgent[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    summary: "Anthropic's terminal coding agent.",
    kind: "cli",
    matchNames: ["claude code"],
  },
  {
    id: "cursor",
    name: "Cursor",
    summary: "AI code editor with one-click MCP install.",
    kind: "ide",
    matchNames: ["cursor"],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    summary: "OpenAI's ChatGPT via custom MCP connectors.",
    kind: "desktop",
    matchNames: ["chatgpt"],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    summary: "Google Antigravity IDE and agentic workspace.",
    kind: "ide",
    matchNames: ["antigravity"],
  },
  {
    id: "codex",
    name: "Codex",
    summary: "OpenAI's CLI coding agent.",
    kind: "cli",
    matchNames: ["codex"],
  },
  {
    id: "vscode",
    name: "VS Code",
    summary: "Visual Studio Code with GitHub Copilot and MCP.",
    kind: "ide",
    matchNames: ["visual studio code", "vs code", "vscode"],
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    summary: "Claude desktop app via custom connectors.",
    kind: "desktop",
    matchNames: ["claude desktop", "claude.ai"],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    summary: "AI editor configured via mcp_config.json.",
    kind: "ide",
    matchNames: ["windsurf"],
  },
  {
    id: "other",
    name: "Other MCP client",
    summary: "Any agent supporting Streamable HTTP MCP and OAuth 2.1.",
    kind: "generic",
    matchNames: [],
  },
];

/** Normalizes the configured MCP worker origin into the Streamable HTTP `/mcp` endpoint URL. */
export function mcpEndpointUrl(baseUrl: string): string {
  return new URL("/mcp", baseUrl).toString();
}

/** Setup command, JSON snippet, and optional deep link for connecting an external MCP client. */
export function externalAgentSetup(
  agentId: ExternalAgentId,
  mcpEndpoint: string,
): ExternalAgentSetup {
  switch (agentId) {
    case "claude-code":
      return {
        instruction: "Run this command in your terminal, then start Claude Code.",
        snippetLabel: "Terminal command",
        snippet: `claude mcp add --transport http zerocanvas ${mcpEndpoint}`,
      };
    case "cursor": {
      const config = btoa(JSON.stringify({ url: mcpEndpoint }));
      return {
        deepLink: {
          label: "Open in Cursor",
          href: `cursor://anysphere.cursor-deeplink/mcp/install?name=zerocanvas&config=${encodeURIComponent(config)}`,
        },
        instruction:
          "Open Cursor directly to install ZeroCanvas, or add this entry to ~/.cursor/mcp.json.",
        snippetLabel: "Manual config (~/.cursor/mcp.json)",
        snippet: JSON.stringify({ mcpServers: { zerocanvas: { url: mcpEndpoint } } }, null, 2),
      };
    }
    case "chatgpt":
      return {
        instruction:
          "In ChatGPT, open Settings → Apps & Connectors → Create, select OAuth, and paste this URL.",
        snippetLabel: "MCP server URL",
        snippet: mcpEndpoint,
      };
    case "antigravity":
      return {
        instruction:
          "In Antigravity, open MCP Servers → Manage MCP Servers → View raw config and add this entry.",
        snippetLabel: "Config (mcp_config.json)",
        snippet: JSON.stringify(
          { mcpServers: { zerocanvas: { serverUrl: mcpEndpoint } } },
          null,
          2,
        ),
      };
    case "codex":
      return {
        instruction: "Run this command in your terminal to register ZeroCanvas with Codex.",
        snippetLabel: "Terminal command",
        snippet: `codex mcp add zerocanvas --url ${mcpEndpoint}`,
      };
    case "vscode": {
      const payload = JSON.stringify({ name: "zerocanvas", type: "http", url: mcpEndpoint });
      return {
        deepLink: {
          label: "Open in VS Code",
          href: `vscode:mcp/install?${encodeURIComponent(payload)}`,
        },
        instruction:
          "Open VS Code directly to install ZeroCanvas, or add this server to .vscode/mcp.json.",
        snippetLabel: "Manual config (.vscode/mcp.json)",
        snippet: JSON.stringify(
          { servers: { zerocanvas: { type: "http", url: mcpEndpoint } } },
          null,
          2,
        ),
      };
    }
    case "claude-desktop":
      return {
        instruction:
          "In Claude Desktop, open Settings → Connectors → Add custom connector and paste this URL.",
        snippetLabel: "MCP server URL",
        snippet: mcpEndpoint,
      };
    case "windsurf":
      return {
        instruction: "Add this server entry to ~/.codeium/windsurf/mcp_config.json and reload.",
        snippetLabel: "Config (~/.codeium/windsurf/mcp_config.json)",
        snippet: JSON.stringify(
          { mcpServers: { zerocanvas: { serverUrl: mcpEndpoint } } },
          null,
          2,
        ),
      };
    case "other":
      return {
        instruction:
          "Point your MCP client at this Streamable HTTP endpoint (OAuth 2.1 with PKCE).",
        snippetLabel: "MCP config",
        snippet: JSON.stringify({ mcpServers: { zerocanvas: { url: mcpEndpoint } } }, null, 2),
      };
  }
}

/** Whether any active connection matches a listed external agent by client name. */
export function isAgentConnected(
  agent: ExternalAgent,
  connections: readonly Pick<McpConnectionView, "client">[] | null,
): boolean {
  if (!connections?.length || agent.matchNames.length === 0) return false;
  return connections.some((c) => {
    const lower = c.client.toLowerCase();
    return agent.matchNames.some((needle) => lower.includes(needle));
  });
}
