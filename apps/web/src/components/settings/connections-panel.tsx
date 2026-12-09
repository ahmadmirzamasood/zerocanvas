"use client";

import type { McpConnectionView } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@zerocanvas/ui/components/dialog";
import { useEffect, useRef, useState } from "react";
import { ApiRequestError, connectionsApi } from "@/lib/api-client";
import {
  describeProjects,
  EXTERNAL_AGENTS,
  type ExternalAgent,
  externalAgentSetup,
  isAgentConnected,
} from "@/lib/connections";

// UTC, so server and browser render the same text.
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

/**
 * Settings → Connections: directory of external MCP agents users can connect, plus the active
 * OAuth grants for this user and workspace, each of which can be disconnected.
 */
export function ConnectionsPanel({
  initial,
  mcpEndpoint,
}: {
  initial: McpConnectionView[] | null;
  mcpEndpoint: string | null;
}) {
  const [connections, setConnections] = useState(initial);
  const [connecting, setConnecting] = useState<ExternalAgent | null>(null);
  const [copiedKey, setCopiedKey] = useState<"snippet" | "url" | null>(null);
  const [confirming, setConfirming] = useState<McpConnectionView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(
    initial === null
      ? "Connected MCP clients can't be loaded right now. Reload in a minute."
      : null,
  );
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  async function copyText(key: "snippet" | "url", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedKey(null), 2_000);
    } catch {
      setCopiedKey(null);
    }
  }

  async function disconnect(c: McpConnectionView) {
    setPending(true);
    setError(null);
    try {
      await connectionsApi.revoke(c.id);
      setConnections((list) => list?.filter((x) => x.id !== c.id) ?? null);
      setConfirming(null);
    } catch (e) {
      setConfirming(null);
      setError(e instanceof ApiRequestError ? e.message : "Couldn't disconnect. Try again.");
    } finally {
      setPending(false);
    }
  }

  const setup = connecting && mcpEndpoint ? externalAgentSetup(connecting.id, mcpEndpoint) : null;

  return (
    <section aria-labelledby="connections-heading" className="grid gap-8">
      <div className="grid gap-1">
        <h1 id="connections-heading" className="text-2xl font-semibold tracking-tight">
          Connections
        </h1>
        <p className="text-sm text-muted-foreground">
          Connect external AI agents to this workspace over MCP, or manage clients you have already
          approved.
        </p>
      </div>

      <div className="grid gap-3">
        <div className="grid gap-0.5">
          <h2 className="text-base font-semibold">Connect an external agent</h2>
          <p className="text-sm text-muted-foreground">
            Choose an agent to get a one-click install link or setup command. You will pick which
            projects to share when it connects.
          </p>
        </div>
        {mcpEndpoint === null ? (
          <p className="rounded-xl border bg-muted/40 p-5 text-sm text-muted-foreground">
            The MCP server is not configured in this environment yet.
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2" data-testid="external-agents-list">
            {EXTERNAL_AGENTS.map((agent) => {
              const connected = isAgentConnected(agent, connections);
              return (
                <li
                  key={agent.id}
                  data-testid={`external-agent-${agent.id}`}
                  className="flex flex-col justify-between gap-3 rounded-xl border p-4"
                >
                  <div className="grid gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{agent.name}</span>
                      {connected ? (
                        <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                          Connected
                        </span>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{agent.summary}</p>
                  </div>
                  <div className="flex items-center">
                    <Button
                      type="button"
                      variant={connected ? "outline" : "default"}
                      size="sm"
                      onClick={() => {
                        setCopiedKey(null);
                        setConnecting(agent);
                      }}
                    >
                      {agent.id === "other" ? "Connect MCP client" : `Connect with ${agent.name}`}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="grid gap-3">
        <div className="grid gap-0.5">
          <h2 className="text-base font-semibold">Connected clients</h2>
          <p className="text-sm text-muted-foreground">
            MCP clients you allowed to use this workspace. Disconnecting one signs it out at once;
            it has to ask you again to come back.
          </p>
        </div>
        {connections && connections.length === 0 ? (
          <p className="rounded-xl border bg-muted/40 p-5 text-sm text-muted-foreground">
            No MCP clients are connected. When you connect one, such as Claude Code, it shows here.
          </p>
        ) : null}
        {connections?.length ? (
          <ul className="divide-y rounded-xl border">
            {connections.map((c) => {
              const projects = describeProjects(c);
              return (
                <li
                  key={c.id}
                  data-testid="mcp-connection"
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
                >
                  <div className="grid min-w-0 gap-0.5 text-sm">
                    <span className="font-medium">{c.client}</span>
                    <span className="text-muted-foreground">
                      {c.scopes.includes("write") ? "Read and change" : "Read only"}
                      {projects ? ` · ${projects}` : ""}
                    </span>
                    <span className="text-muted-foreground">
                      {`Connected ${dateFormat.format(new Date(c.createdAt))} · `}
                      {c.lastUsedAt
                        ? `last used ${dateFormat.format(new Date(c.lastUsedAt))}`
                        : "not used yet"}
                    </span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    onClick={() => {
                      setError(null);
                      setConfirming(c);
                    }}
                    aria-label={`Disconnect ${c.client}`}
                  >
                    Disconnect
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <Dialog
        open={connecting !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConnecting(null);
            setCopiedKey(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {connecting?.id === "other"
                ? "Connect an MCP client"
                : `Connect with ${connecting?.name}`}
            </DialogTitle>
            <DialogDescription>{setup?.instruction}</DialogDescription>
          </DialogHeader>
          {setup && mcpEndpoint ? (
            <div className="grid gap-4">
              {setup.deepLink ? (
                <div>
                  <Button asChild>
                    <a href={setup.deepLink.href}>{setup.deepLink.label}</a>
                  </Button>
                </div>
              ) : null}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {setup.snippetLabel}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => copyText("snippet", setup.snippet)}
                  >
                    {copiedKey === "snippet" ? "Copied" : "Copy"}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg border bg-muted/50 p-3 text-xs">
                  <code>{setup.snippet}</code>
                </pre>
              </div>
              {setup.snippet !== mcpEndpoint ? (
                <div className="grid gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      MCP server URL
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copyText("url", mcpEndpoint)}
                    >
                      {copiedKey === "url" ? "Copied" : "Copy URL"}
                    </Button>
                  </div>
                  <code className="block overflow-x-auto rounded-lg border bg-muted/50 px-3 py-2 text-xs">
                    {mcpEndpoint}
                  </code>
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">
                The first time your agent connects, your browser opens ZeroCanvas so you can choose
                which projects to share and approve access.
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Done
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open && !pending) setConfirming(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect {confirming?.client}?</DialogTitle>
            <DialogDescription>
              It loses access to this workspace at once, including anything it's doing now. To use
              it again, connect it again and approve access.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              onClick={() => confirming && disconnect(confirming)}
            >
              {pending ? "Disconnecting…" : "Disconnect"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
