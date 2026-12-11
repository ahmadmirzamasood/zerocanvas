import { describe, expect, it } from "vitest";
import {
  describeProjects,
  EXTERNAL_AGENTS,
  externalAgentSetup,
  isAgentConnected,
  mcpEndpointUrl,
} from "./connections";

describe("describeProjects", () => {
  it("names the projects a connection reaches", () => {
    expect(describeProjects({ projects: 2, projectNames: ["Site", "Blog"] })).toBe("Site, Blog");
  });

  it("counts projects deleted since the grant", () => {
    expect(describeProjects({ projects: 3, projectNames: ["Site"] })).toBe(
      "Site and 2 deleted projects",
    );
    expect(describeProjects({ projects: 1, projectNames: [] })).toBe("1 deleted project");
  });

  it("falls back to the count for grants made before names were recorded", () => {
    expect(describeProjects({ projects: 1, projectNames: null })).toBe("1 project");
    expect(describeProjects({ projects: null, projectNames: null })).toBeNull();
  });
});

describe("mcpEndpointUrl", () => {
  it("resolves /mcp against the configured MCP base URL", () => {
    expect(mcpEndpointUrl("https://mcp.zerocanvas.app")).toBe("https://mcp.zerocanvas.app/mcp");
    expect(mcpEndpointUrl("https://mcp-staging.zerocanvas.app/")).toBe(
      "https://mcp-staging.zerocanvas.app/mcp",
    );
    expect(mcpEndpointUrl("http://127.0.0.1:8789")).toBe("http://127.0.0.1:8789/mcp");
  });
});

describe("externalAgentSetup", () => {
  const endpoint = "https://mcp.zerocanvas.app/mcp";

  it("provides setup instructions and a snippet for every listed external agent", () => {
    for (const agent of EXTERNAL_AGENTS) {
      const setup = externalAgentSetup(agent.id, endpoint);
      expect(setup.instruction.length).toBeGreaterThan(0);
      expect(setup.snippetLabel.length).toBeGreaterThan(0);
      expect(setup.snippet).toContain(endpoint);
    }
  });

  it("includes only Claude Code, Grok Build, and Codex", () => {
    const ids = EXTERNAL_AGENTS.map((a) => a.id);
    expect(ids).toEqual(["claude-code", "grok-build", "codex"]);
  });

  it("builds CLI commands for Claude Code, Grok Build, and Codex", () => {
    expect(externalAgentSetup("claude-code", endpoint).snippet).toBe(
      `claude mcp add --transport http zerocanvas ${endpoint}`,
    );
    expect(externalAgentSetup("grok-build", endpoint).snippet).toBe(
      `grok mcp add --transport http zerocanvas ${endpoint}`,
    );
    expect(externalAgentSetup("codex", endpoint).snippet).toBe(
      `codex mcp add zerocanvas --url ${endpoint}`,
    );
  });
});

describe("isAgentConnected", () => {
  it("matches connected client names case-insensitively", () => {
    const claudeCode = EXTERNAL_AGENTS.find((a) => a.id === "claude-code");
    const grokBuild = EXTERNAL_AGENTS.find((a) => a.id === "grok-build");
    const codex = EXTERNAL_AGENTS.find((a) => a.id === "codex");
    expect(claudeCode && grokBuild && codex).toBeTruthy();
    if (!claudeCode || !grokBuild || !codex) return;

    const connections = [{ client: "Claude Code CLI" }];
    expect(isAgentConnected(claudeCode, connections)).toBe(true);
    expect(isAgentConnected(grokBuild, connections)).toBe(false);
    expect(isAgentConnected(codex, connections)).toBe(false);
    expect(isAgentConnected(claudeCode, null)).toBe(false);
  });
});
