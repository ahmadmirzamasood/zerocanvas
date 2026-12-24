"use client";

/**
 * In-editor local-agent composer mounted only when ZeroCanvas Desktop injects `host.desktopAgent`
 * (`docs/engineering/DESKTOP_AGENTS.md §1, §4.3, §6`). Hosted web mode never renders this panel.
 */
import { PROVIDER_DISPLAY_NAMES } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { Link2Icon, RefreshCwIcon, SendIcon, SquareIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";
import type { DesktopAgentHost } from "../host.ts";
import { AgentApprovalPrompt } from "./agent-approval-prompt.tsx";
import { AgentProgress } from "./agent-progress.tsx";
import { agentStatusHint } from "./agent-status.ts";
import { ComposerEffortBars } from "./composer-effort-bars.tsx";
import { ComposerModelPicker } from "./composer-model-picker.tsx";
import { capabilitiesForSelection, getSelectionEffort, setSelectionEffort } from "./effort-step.ts";
import { UsageLimitCapsules, UsageLimitPauseDivider } from "./usage-limit-ui.tsx";

export type DesktopAgentPanelProps = {
  desktop: DesktopAgentHost;
};

export function DesktopAgentPanel({ desktop }: DesktopAgentPanelProps) {
  const [prompt, setPrompt] = useState("");
  const capabilities = capabilitiesForSelection(desktop.selection, desktop.catalog);
  const activeEffort = getSelectionEffort(desktop.selection);
  const readyCount = desktop.providers.filter((p) => p.installed && p.authenticated).length;
  const hints = desktop.providers.flatMap((p) => {
    const hint = p.problem === "unsupported" || !p.installed ? null : agentStatusHint(p);
    return hint ? [{ provider: p.provider, hint }] : [];
  });
  const running = Boolean(desktop.running);
  const mcpNeedsConnect = Boolean(desktop.mcpStatus && !desktop.mcpStatus.connected);

  const { unsentPrompt } = desktop;
  useEffect(() => {
    if (unsentPrompt) setPrompt((typed) => typed || unsentPrompt.text);
  }, [unsentPrompt]);

  const submit = () => {
    const trimmed = prompt.trim();
    if (!trimmed || running) return;
    setPrompt("");
    void desktop.onSendPrompt(trimmed);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col justify-between gap-3 p-3 text-sm"
      data-testid="desktop-agent-composer"
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {readyCount === 0
              ? "No local agents ready"
              : readyCount === 1
                ? "1 local agent ready"
                : `${readyCount} local agents ready`}
          </span>
          {desktop.onRefreshProviders ? (
            <button
              type="button"
              aria-label="Refresh local agents"
              onClick={desktop.onRefreshProviders}
              className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCwIcon className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>

        {readyCount === 0 && desktop.providers.length > 0 ? (
          <div className="grid gap-1 text-xs text-muted-foreground">
            {hints.map(({ provider, hint }) => (
              <p key={provider}>
                {PROVIDER_DISPLAY_NAMES[provider]}: {hint}
              </p>
            ))}
            {hints.length === 0 ? (
              <p>Install Claude Code, Codex, Grok Build or Antigravity, then refresh.</p>
            ) : null}
          </div>
        ) : null}

        {/* Access is approved once per project and shared by every agent, so no agent is named. */}
        {desktop.mcpStatus ? (
          <div
            className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs"
            data-testid="desktop-mcp-status"
          >
            <span className="min-w-0 text-muted-foreground">
              {desktop.mcpStatus.connected
                ? "ZeroCanvas MCP connected"
                : desktop.awaitingAccess
                  ? "Approve access in your browser to continue"
                  : desktop.mcpStatus.disconnected
                    ? "Your agents are disconnected from this project"
                    : "Your agents connect to this project when you send a message"}
            </span>
            {mcpNeedsConnect && desktop.onConnectMcp ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={() => void desktop.onConnectMcp?.()}
              >
                <Link2Icon className="mr-1 size-3" aria-hidden />
                Connect
              </Button>
            ) : null}
          </div>
        ) : null}

        {desktop.mcpError ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {desktop.mcpError}
          </p>
        ) : null}

        {desktop.activity ? (
          <AgentProgress activity={desktop.activity} provider={desktop.selection.provider} />
        ) : null}

        {desktop.approval && desktop.onRespondApproval ? (
          <AgentApprovalPrompt
            key={desktop.approval.requestId}
            approval={desktop.approval}
            provider={desktop.selection.provider}
            onRespond={desktop.onRespondApproval}
          />
        ) : null}

        {desktop.outputText ? (
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-2 text-xs text-foreground">
            {desktop.outputText}
          </div>
        ) : null}

        {desktop.usageSnapshots && desktop.usageSnapshots.length > 0 ? (
          <UsageLimitCapsules snapshots={desktop.usageSnapshots} />
        ) : null}

        {desktop.usageLimitRecovery ? (
          <UsageLimitPauseDivider
            recovery={desktop.usageLimitRecovery}
            onCancel={desktop.onCancelRecovery}
          />
        ) : null}
      </div>

      <div className="grid gap-2 rounded-lg border bg-background p-2">
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={3}
          disabled={running}
          placeholder="Ask your local agent to design or update this page…"
          aria-label="Agent prompt"
          className="w-full resize-none bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
        />

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <ComposerModelPicker
              providers={desktop.providers}
              catalog={desktop.catalog}
              selection={desktop.selection}
              onChange={desktop.onSelectionChange}
              favorites={desktop.favorites}
              onToggleFavorite={desktop.onToggleFavorite}
              disabled={running}
            />
            <ComposerEffortBars
              levels={capabilities.reasoningEffortLevels}
              value={activeEffort}
              onChange={(effort) =>
                desktop.onSelectionChange(setSelectionEffort(desktop.selection, effort))
              }
              disabled={running}
            />
          </div>

          {running ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="h-7 px-2 text-xs"
              onClick={desktop.onStopTurn}
            >
              <SquareIcon className="mr-1 size-3" aria-hidden />
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={prompt.trim().length === 0 || readyCount === 0}
              onClick={submit}
            >
              <SendIcon className="mr-1 size-3" aria-hidden />
              Send
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
