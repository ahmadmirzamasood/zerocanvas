import {
  DEFAULT_MODEL_CATALOG,
  type ProviderDetectionStatus,
  type ProviderUsageSnapshot,
  type UsageLimitRecovery,
} from "@zerocanvas/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DesktopAgentHost } from "../host.ts";
import { AgentsPanel } from "../panels.tsx";
import { AgentProgress } from "./agent-progress.tsx";
import { ComposerEffortBars } from "./composer-effort-bars.tsx";
import { ComposerModelPicker } from "./composer-model-picker.tsx";
import { UsageLimitCapsules, UsageLimitPauseDivider } from "./usage-limit-ui.tsx";

const PROVIDERS: ProviderDetectionStatus[] = [
  { provider: "claudeAgent", installed: true, authenticated: true, version: "2.1.0" },
  { provider: "codex", installed: true, authenticated: false, version: "0.42.0" },
  { provider: "opencode", installed: false, authenticated: false },
];

const SNAPSHOTS: ProviderUsageSnapshot[] = [
  {
    provider: "claudeAgent",
    status: "ok",
    fetchedAt: "2026-12-12T11:59:00.000Z",
    windows: [
      {
        id: "5h",
        label: "5h",
        usedPercent: 62,
        resetAt: "2026-12-12T14:00:00.000Z",
      },
    ],
  },
];

const RECOVERY: UsageLimitRecovery = {
  id: "rec-1",
  turnId: "turn-1",
  resetAt: "2026-12-12T12:04:30.000Z",
  autoResume: true,
  state: "waiting",
  provider: "claudeAgent",
  providerInstanceId: "default",
  model: "claude-sonnet-5",
  bindingKey: "bind-abc",
  policyEpoch: 1,
};

const NOW = Date.parse("2026-12-12T12:00:00.000Z");

describe("ComposerEffortBars", () => {
  it("renders nothing when the model has an empty effort ladder", () => {
    const html = renderToStaticMarkup(
      <ComposerEffortBars levels={[]} value={null} onChange={() => {}} />,
    );
    expect(html).toBe("");
  });

  it("renders effort bars and active label when levels exist", () => {
    const levels = DEFAULT_MODEL_CATALOG.claudeAgent[0]?.capabilities.reasoningEffortLevels ?? [];
    const html = renderToStaticMarkup(
      <ComposerEffortBars levels={levels} value="ultrathink" onChange={() => {}} />,
    );
    expect(html).toContain('data-testid="composer-effort-bars"');
    expect(html).toContain('aria-label="Reasoning effort: Ultrathink"');
    expect(html).toContain("Ultrathink");
  });
});

describe("ComposerModelPicker", () => {
  it("renders active model trigger and fast mode indicator", () => {
    const html = renderToStaticMarkup(
      <ComposerModelPicker
        providers={PROVIDERS}
        selection={{
          provider: "claudeAgent",
          model: "claude-sonnet-5",
          options: { fastMode: true, effort: "high" },
        }}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('data-testid="composer-model-picker"');
    expect(html).toContain("Claude Sonnet 5");
    expect(html).toContain('aria-label="Fast mode on"');
  });
});

describe("UsageLimitCapsules and UsageLimitPauseDivider", () => {
  it("renders quota capsules with percentage and reset countdown", () => {
    const html = renderToStaticMarkup(<UsageLimitCapsules snapshots={SNAPSHOTS} nowMs={NOW} />);
    expect(html).toContain('data-testid="usage-limit-capsules"');
    expect(html).toContain("Claude");
    expect(html).toContain("62%");
    expect(html).toContain("2h");
  });

  it("renders pause divider with countdown and cancel button while waiting", () => {
    const html = renderToStaticMarkup(
      <UsageLimitPauseDivider recovery={RECOVERY} onCancel={() => {}} nowMs={NOW} />,
    );
    expect(html).toContain('data-testid="usage-limit-pause-divider"');
    expect(html).toContain("Claude rate limit reached · Auto-resuming in 4m 30s");
    expect(html).toContain("Cancel");
  });

  it("renders resuming state without a cancel button", () => {
    const html = renderToStaticMarkup(
      <UsageLimitPauseDivider
        recovery={{ ...RECOVERY, state: "resuming" }}
        onCancel={() => {}}
        nowMs={NOW}
      />,
    );
    expect(html).toContain("Resuming Claude turn…");
    expect(html).not.toContain(">Cancel<");
  });
});

describe("AgentsPanel desktop bridge gating", () => {
  it("keeps the in-editor composer hidden in hosted web mode", () => {
    const html = renderToStaticMarkup(<AgentsPanel />);
    expect(html).toContain("Use your own agent");
    expect(html).toContain("Open Connections");
    expect(html).not.toContain("desktop-agent-composer");
  });

  it("mounts the desktop composer when desktopAgent bridge is injected", () => {
    const desktopAgent: DesktopAgentHost = {
      providers: PROVIDERS,
      selection: {
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        options: { effort: "high" },
      },
      onSelectionChange: () => {},
      usageSnapshots: SNAPSHOTS,
      usageLimitRecovery: RECOVERY,
      onCancelRecovery: () => {},
      onSendPrompt: () => {},
    };
    const html = renderToStaticMarkup(<AgentsPanel desktopAgent={desktopAgent} />);
    expect(html).toContain('data-testid="desktop-agent-composer"');
    expect(html).toContain("1 local agent ready");
    expect(html).toContain('data-testid="composer-model-picker"');
    expect(html).toContain('data-testid="composer-effort-bars"');
    expect(html).toContain('data-testid="usage-limit-capsules"');
    expect(html).toContain('data-testid="usage-limit-pause-divider"');
    expect(html).not.toContain("Use your own agent");
  });

  it("shows each step and the elapsed time while the agent works", () => {
    const html = renderToStaticMarkup(
      <AgentProgress
        provider="claudeAgent"
        nowMs={43_000}
        activity={{
          startedAtMs: 1_000,
          phase: "working",
          steps: [
            { id: 0, toolName: "get_design_context", status: "completed" },
            { id: 1, toolName: "find_nodes", status: "completed" },
            { id: 2, toolName: "get_node", status: "completed" },
            { id: 3, toolName: "add_svg", status: "failed" },
            { id: 4, toolName: "insert_nodes", status: "completed" },
            { id: 5, toolName: "update_node", status: "running" },
          ],
        }}
      />,
    );
    expect(html).toContain("Claude is working");
    expect(html).toContain("42s");
    expect(html).toContain("1 earlier step");
    expect(html).not.toContain("Read design context");
    expect(html).toContain("Add svg (failed)");
    expect(html).toContain("Update layer");
  });

  it("says how to get an agent ready when none is", () => {
    const base: DesktopAgentHost = {
      providers: [{ provider: "claudeAgent", installed: true, authenticated: false }],
      selection: { provider: "claudeAgent", model: "claude-sonnet-5" },
      onSelectionChange: () => {},
      onSendPrompt: () => {},
    };
    const signedOut = renderToStaticMarkup(<AgentsPanel desktopAgent={base} />);
    expect(signedOut).toContain("claude auth login");
    expect(signedOut).not.toContain("codex login");

    const missing = renderToStaticMarkup(
      <AgentsPanel
        desktopAgent={{
          ...base,
          providers: [{ provider: "claudeAgent", installed: false, authenticated: false }],
        }}
      />,
    );
    expect(missing).toContain("Install Claude Code, Codex, Grok Build or Antigravity");
  });

  it("shows what the agent asks permission for, with the answers it accepts", () => {
    const render = (canAlwaysAllow: boolean) =>
      renderToStaticMarkup(
        <AgentsPanel
          desktopAgent={{
            providers: PROVIDERS,
            selection: { provider: "antigravity", model: "antigravity-default" },
            onSelectionChange: () => {},
            onSendPrompt: () => {},
            approval: {
              requestId: "r1",
              title: "Run build",
              detail: "npm run build",
              canAlwaysAllow,
            },
            onRespondApproval: () => {},
          }}
        />,
      );
    const html = render(true);
    expect(html).toContain("Antigravity asks for permission");
    expect(html).toContain("npm run build");
    expect(html).toContain("Always allow");
    expect(render(false)).not.toContain("Always allow");
  });

  it("renders project MCP connect prompt and connected status in DesktopAgentPanel", () => {
    const base: DesktopAgentHost = {
      providers: PROVIDERS,
      selection: {
        provider: "claudeAgent",
        model: "claude-sonnet-5",
        options: { effort: "high" },
      },
      onSelectionChange: () => {},
      onSendPrompt: () => {},
      onConnectMcp: () => {},
    };

    const disconnectedHtml = renderToStaticMarkup(
      <AgentsPanel
        desktopAgent={{
          ...base,
          mcpStatus: { connected: false, projectId: "proj_1", scopes: [] },
        }}
      />,
    );
    expect(disconnectedHtml).toContain('data-testid="desktop-mcp-status"');
    expect(disconnectedHtml).toContain(
      "Your agents connect to this project when you send a message",
    );
    const stoppedHtml = renderToStaticMarkup(
      <AgentsPanel
        desktopAgent={{
          ...base,
          mcpStatus: { connected: false, disconnected: true, projectId: "proj_1", scopes: [] },
        }}
      />,
    );
    expect(stoppedHtml).toContain("Your agents are disconnected from this project");
    expect(disconnectedHtml).toContain("Connect");

    const connectedHtml = renderToStaticMarkup(
      <AgentsPanel
        desktopAgent={{
          ...base,
          mcpStatus: {
            connected: true,
            projectId: "proj_1",
            mcpUrl: "https://mcp.zerocanvas.app",
            clientName: "Claude Code",
            scopes: ["read", "write"],
          },
          outputText: "Added hero heading.",
        }}
      />,
    );
    expect(connectedHtml).toContain("ZeroCanvas MCP connected");
    expect(connectedHtml).toContain("Added hero heading.");
  });

  it("doesn't name the agent that was approved first after switching to another one", () => {
    const html = renderToStaticMarkup(
      <AgentsPanel
        desktopAgent={{
          providers: PROVIDERS,
          selection: { provider: "antigravity", model: "default" },
          onSelectionChange: () => {},
          onSendPrompt: () => {},
          mcpStatus: {
            connected: true,
            projectId: "proj_1",
            clientName: "Claude Code",
            scopes: ["read", "write"],
          },
        }}
      />,
    );
    const status = html.split('data-testid="desktop-mcp-status"')[1]?.split("</div>")[0];
    expect(status).toContain("ZeroCanvas MCP connected");
    expect(status).not.toContain("Claude Code");
  });
});
