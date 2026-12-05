"use client";

import type { McpConnection } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { useState } from "react";
import { ApiRequestError, connectionsApi } from "@/lib/api-client";

// UTC, so server and browser render the same text.
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

/** MCP clients this user connected to the workspace, each with a Disconnect button. */
export function ConnectionsPanel({ initial }: { initial: McpConnection[] | null }) {
  const [connections, setConnections] = useState(initial);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    initial === null
      ? "Connected MCP clients can't be loaded right now. Reload in a minute."
      : null,
  );

  async function disconnect(c: McpConnection) {
    setPending(c.id);
    setError(null);
    try {
      await connectionsApi.revoke(c.id);
      setConnections((list) => list?.filter((x) => x.id !== c.id) ?? null);
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Couldn't disconnect. Try again.");
    } finally {
      setPending(null);
    }
  }

  return (
    <section aria-labelledby="connections-heading" className="grid gap-6">
      <div className="grid gap-1">
        <h1 id="connections-heading" className="text-2xl font-semibold tracking-tight">
          Connections
        </h1>
        <p className="text-sm text-muted-foreground">
          MCP clients you allowed to use this workspace. Disconnecting one signs it out at once; it
          has to ask you again to come back.
        </p>
      </div>
      {connections && connections.length === 0 ? (
        <p className="rounded-xl border bg-muted/40 p-5 text-sm text-muted-foreground">
          No MCP clients are connected. When you connect one, such as Claude Code, it shows here.
        </p>
      ) : null}
      {connections?.length ? (
        <ul className="divide-y rounded-xl border">
          {connections.map((c) => (
            <li
              key={c.id}
              data-testid="mcp-connection"
              className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
            >
              <div className="grid gap-0.5 text-sm">
                <span className="font-medium">{c.client}</span>
                <span className="text-muted-foreground">
                  {c.scopes.includes("write") ? "Read and change" : "Read only"}
                  {c.projects !== null
                    ? ` · ${c.projects} project${c.projects === 1 ? "" : "s"}`
                    : ""}
                  {` · connected ${dateFormat.format(new Date(c.createdAt))}`}
                </span>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== null}
                onClick={() => disconnect(c)}
                aria-label={`Disconnect ${c.client}`}
              >
                {pending === c.id ? "Disconnecting…" : "Disconnect"}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
