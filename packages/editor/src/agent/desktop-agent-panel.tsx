"use client";

/**
 * In-editor local-agent composer mounted only when ZeroCanvas Desktop injects `host.desktopAgent`
 * (`docs/engineering/DESKTOP_AGENTS.md §1, §4.3, §6`). Hosted web mode never renders this panel.
 */
import { Button } from "@zerocanvas/ui/components/button";
import { Link2Icon, RefreshCwIcon, SendIcon, SquareIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import type { DesktopAgentHost } from "../host.ts";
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
  const running = Boolean(desktop.running);
  const mcpNeedsConnect = Boolean(desktop.mcpStatus && !desktop.mcpStatus.connected);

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
      <div className="grid gap-2.5">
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

        {desktop.mcpStatus ? (
          <div
            className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs"
            data-testid="desktop-mcp-status"
          >
            <span className="truncate text-muted-foreground">
              {desktop.mcpStatus.connected
                ? `ZeroCanvas MCP connected${desktop.mcpStatus.clientName ? ` (${desktop.mcpStatus.clientName})` : ""}`
                : "Connect ZeroCanvas MCP to edit this project"}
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
