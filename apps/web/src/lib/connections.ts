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

export type ExternalAgentId = "claude-code" | "grok-build" | "codex";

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
    id: "grok-build",
    name: "Grok Build",
    summary: "xAI's coding agent.",
    kind: "cli",
    matchNames: ["grok build"],
  },
  {
    id: "codex",
    name: "Codex",
    summary: "OpenAI's CLI coding agent.",
    kind: "cli",
    matchNames: ["codex"],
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
    case "grok-build":
      return {
        instruction: "Run this command in your terminal to register ZeroCanvas with Grok Build.",
        snippetLabel: "Terminal command",
        snippet: `grok mcp add --transport http zerocanvas ${mcpEndpoint}`,
      };
    case "codex":
      return {
        instruction: "Run this command in your terminal to register ZeroCanvas with Codex.",
        snippetLabel: "Terminal command",
        snippet: `codex mcp add zerocanvas --url ${mcpEndpoint}`,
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
