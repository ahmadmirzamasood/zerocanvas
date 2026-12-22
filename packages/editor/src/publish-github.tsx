"use client";

/** Publish → GitHub (PRD F21, Pro): the project's code as commits in the user's repository. */
import type { GitHubPublishStatus } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { DialogFooter } from "@zerocanvas/ui/components/dialog";
import { Input } from "@zerocanvas/ui/components/input";
import { Label } from "@zerocanvas/ui/components/label";
import { LoaderCircleIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import type { PublishHost } from "./host.ts";
import { PublishError, selectClass, usePublish } from "./publish-state.tsx";

const isRunning = (status: GitHubPublishStatus) => status.run?.state === "running";

export function GitHubTab({ github }: { github: PublishHost["github"] }) {
  const { status, error, busy, run } = usePublish(github.status, isRunning);
  if (!status)
    return error ? (
      <PublishError message={error} />
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  const note = !status.allowed
    ? "Publishing to GitHub is part of Pro. On Free you can share the site with a temporary link."
    : !status.available
      ? "GitHub isn't set up on this server yet."
      : null;
  if (note) return <p className="text-sm text-muted-foreground">{note}</p>;
  if (!status.account)
    return (
      <div className="grid gap-4">
        <p className="text-sm text-muted-foreground">
          Every time you publish, ZeroCanvas adds a commit with the site's code to a repository you
          choose. It can only reach the repositories you pick on GitHub.
        </p>
        <PublishError message={error} />
        <DialogFooter>
          <Button asChild>
            <a href={github.connectUrl}>Connect GitHub</a>
          </Button>
        </DialogFooter>
      </div>
    );
  return (
    <div className="grid gap-4">
      <PublishError message={error} />
      <PushForm
        // Starts again from the saved repository after a publish or a new connection.
        key={`${status.account.login} ${status.target?.repoId}`}
        status={{ ...status, account: status.account }}
        connectUrl={github.connectUrl}
        busy={busy}
        onPublish={(input) => run(() => github.publish(input))}
        onDisconnect={() => run(github.disconnect)}
      />
    </div>
  );
}

function PushForm(props: {
  status: GitHubPublishStatus & { account: NonNullable<GitHubPublishStatus["account"]> };
  connectUrl: string;
  busy: boolean;
  onPublish: (input: { repoId: number; branch: string; acceptedHead?: string }) => void;
  onDisconnect: () => void;
}) {
  const { run, target } = props.status;
  const { login, repos } = props.status.account;
  const [repoId, setRepoId] = useState(
    repos.some((r) => r.id === target?.repoId) ? target?.repoId : repos[0]?.id,
  );
  const [branch, setBranch] = useState(
    (repoId === target?.repoId && target?.branch) ||
      repos.find((r) => r.id === repoId)?.branch ||
      "",
  );
  const running = run?.state === "running";
  // Only for the branch the user was asked about.
  const movedTo =
    run?.state === "failed" && repoId === target?.repoId && branch === target?.branch
      ? run.movedTo
      : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (repoId) props.onPublish({ repoId, branch, ...(movedTo ? { acceptedHead: movedTo } : {}) });
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="github-repo">Repository</Label>
        <select
          id="github-repo"
          value={repoId}
          onChange={(e) => {
            const repo = repos.find((r) => r.id === Number(e.target.value));
            setRepoId(repo?.id);
            setBranch(repo?.branch ?? "");
          }}
          className={selectClass}
        >
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground">
          Connected as {login}.{" "}
          <a href={`${props.connectUrl}&choose=1`} className="underline underline-offset-4">
            Choose other repositories
          </a>
        </p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="github-branch">Branch</Label>
        <Input
          id="github-branch"
          value={branch}
          onChange={(e) => setBranch(e.target.value.trim())}
          required
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <output className="text-sm text-muted-foreground" aria-live="polite">
        {run?.state === "running" ? (
          <span className="flex items-center gap-2">
            <LoaderCircleIcon className="size-4 motion-safe:animate-spin" aria-hidden />
            Publishing to GitHub…
          </span>
        ) : run?.state === "failed" ? (
          <span className="text-destructive">
            {run.message}
            {movedTo
              ? " Publishing adds a commit on top. Edits to files ZeroCanvas writes are replaced, and stay in the branch's history."
              : null}
          </span>
        ) : run ? (
          <>
            Published on{" "}
            {new Date(run.at).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" })}.{" "}
            <a
              href={run.url}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4"
            >
              See the commit
            </a>
          </>
        ) : null}
      </output>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={props.busy || running}
          onClick={props.onDisconnect}
        >
          Disconnect
        </Button>
        <Button type="submit" disabled={props.busy || running || !repoId}>
          {movedTo ? "Publish on top" : "Publish to GitHub"}
        </Button>
      </DialogFooter>
    </form>
  );
}
