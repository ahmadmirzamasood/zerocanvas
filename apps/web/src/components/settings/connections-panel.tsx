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
import { useState } from "react";
import { ApiRequestError, connectionsApi } from "@/lib/api-client";
import { describeProjects } from "@/lib/connections";

// UTC, so server and browser render the same text.
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

/** MCP clients this user connected to the workspace, each of which can be disconnected. */
export function ConnectionsPanel({ initial }: { initial: McpConnectionView[] | null }) {
  const [connections, setConnections] = useState(initial);
  const [confirming, setConfirming] = useState<McpConnectionView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(
    initial === null
      ? "Connected MCP clients can't be loaded right now. Reload in a minute."
      : null,
  );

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
