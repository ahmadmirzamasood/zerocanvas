"use client";

/** Publish → Vercel (PRD F20): the site in the user's own Vercel account. */
import type { VercelPublishInput, VercelPublishStatus } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { DialogFooter } from "@zerocanvas/ui/components/dialog";
import { Label } from "@zerocanvas/ui/components/label";
import { LoaderCircleIcon } from "lucide-react";
import type { FormEvent } from "react";
import type { PublishHost } from "./host.ts";
import { PublishError, selectClass, usePublish } from "./publish-state.tsx";

const isRunning = (status: VercelPublishStatus) => status.run?.state === "running";

export function VercelTab({ vercel }: { vercel: PublishHost["vercel"] }) {
  const { status, error, busy, run } = usePublish(vercel.status, isRunning);
  if (!status)
    return error ? (
      <PublishError message={error} />
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  if (!status.available)
    return <p className="text-sm text-muted-foreground">Vercel isn't set up on this server yet.</p>;
  const badge = status.badge ? " On Free it shows a small “Made with ZeroCanvas” badge." : "";
  if (!status.connected)
    return (
      <div className="grid gap-4">
        <p className="text-sm text-muted-foreground">
          Put the site online in your own Vercel account.{badge}
        </p>
        <PublishError message={error} />
        <DialogFooter>
          <Button asChild>
            <a href={vercel.connectUrl}>Connect Vercel</a>
          </Button>
        </DialogFooter>
      </div>
    );

  const site = status.run;
  const running = isRunning(status);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const via = new FormData(e.currentTarget).get("via") ?? "direct";
    void run(() => vercel.publish(via as VercelPublishInput["via"]));
  };
  return (
    <form onSubmit={submit} className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        The site goes online in your own Vercel account.{badge}
      </p>
      <PublishError message={error} />
      {status.repository ? (
        <div className="grid gap-2">
          <Label htmlFor="vercel-via">Publish</Label>
          <select id="vercel-via" name="via" defaultValue={status.via} className={selectClass}>
            <option value="direct">Directly to Vercel</option>
            <option value="github">
              Through GitHub ({status.repository.name}, {status.repository.branch})
            </option>
          </select>
          <p className="text-xs text-muted-foreground">Each way has its own address on Vercel.</p>
        </div>
      ) : null}
      <output className="grid gap-2 text-sm text-muted-foreground" aria-live="polite">
        {site?.state === "running" ? (
          <span className="flex items-center gap-2">
            <LoaderCircleIcon className="size-4 motion-safe:animate-spin" aria-hidden />
            Publishing to Vercel… This takes about a minute.
          </span>
        ) : site?.state === "failed" ? (
          <span className="text-destructive">
            {site.message}
            {site.movedTo ? " Publish in the GitHub tab to decide what happens to them." : null}
          </span>
        ) : site ? (
          <a
            href={site.url}
            target="_blank"
            rel="noreferrer"
            className="truncate font-medium text-foreground underline-offset-4 hover:underline"
          >
            {site.url.replace(/^https:\/\//, "")}
          </a>
        ) : null}
      </output>
      {status.logs.length ? (
        <details open={site?.state === "failed"} className="text-xs">
          <summary className="cursor-pointer">Build log</summary>
          <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-muted p-3">
            {status.logs.join("\n")}
          </pre>
        </details>
      ) : null}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy || running}
          onClick={() => run(vercel.disconnect)}
        >
          Disconnect
        </Button>
        <Button type="submit" disabled={busy || running}>
          Publish to Vercel
        </Button>
      </DialogFooter>
    </form>
  );
}
