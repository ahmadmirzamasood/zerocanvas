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

  it("builds a valid Cursor deep link with base64 config", () => {
    const setup = externalAgentSetup("cursor", endpoint);
    expect(setup.deepLink?.href).toMatch(
      /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=zerocanvas&config=/,
    );
    const configParam = new URL(setup.deepLink?.href ?? "").searchParams.get("config");
    expect(configParam).toBeTruthy();
    expect(JSON.parse(atob(configParam ?? ""))).toEqual({ url: endpoint });
  });

  it("builds a valid VS Code deep link with URL-encoded JSON", () => {
    const setup = externalAgentSetup("vscode", endpoint);
    expect(setup.deepLink?.href.startsWith("vscode:mcp/install?")).toBe(true);
    const raw = decodeURIComponent((setup.deepLink?.href ?? "").split("?")[1] ?? "");
    expect(JSON.parse(raw)).toEqual({ name: "zerocanvas", type: "http", url: endpoint });
  });

  it("includes Claude Code, Cursor, ChatGPT, and Antigravity", () => {
    const ids = EXTERNAL_AGENTS.map((a) => a.id);
    expect(ids).toEqual(
      expect.arrayContaining(["claude-code", "cursor", "chatgpt", "antigravity"]),
    );
    expect(externalAgentSetup("chatgpt", endpoint).snippet).toBe(endpoint);
    expect(externalAgentSetup("antigravity", endpoint).snippet).toContain(endpoint);
  });

  it("builds CLI commands for Claude Code and Codex", () => {
    expect(externalAgentSetup("claude-code", endpoint).snippet).toBe(
      `claude mcp add --transport http zerocanvas ${endpoint}`,
    );
    expect(externalAgentSetup("codex", endpoint).snippet).toBe(
      `codex mcp add zerocanvas --url ${endpoint}`,
    );
  });
});

describe("isAgentConnected", () => {
  it("matches connected client names case-insensitively", () => {
    const claudeCode = EXTERNAL_AGENTS.find((a) => a.id === "claude-code");
    const cursor = EXTERNAL_AGENTS.find((a) => a.id === "cursor");
    const other = EXTERNAL_AGENTS.find((a) => a.id === "other");
    expect(claudeCode && cursor && other).toBeTruthy();
    if (!claudeCode || !cursor || !other) return;

    const connections = [{ client: "Claude Code CLI" }];
    expect(isAgentConnected(claudeCode, connections)).toBe(true);
    expect(isAgentConnected(cursor, connections)).toBe(false);
    expect(isAgentConnected(other, connections)).toBe(false);
    expect(isAgentConnected(claudeCode, null)).toBe(false);
  });
});
