"use client";

/** What every tab of the Publish dialog does: load, poll while a job runs, act, show errors. */
import { useCallback, useEffect, useState } from "react";
import type { Result } from "./host.ts";

const POLL_MS = 2_000;

export function usePublish<T extends object>(
  read: () => Promise<Result<T>>,
  running: (status: T) => boolean,
) {
  const [status, setStatus] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await read();
    if (r.ok) setStatus(r);
    else setError(r.message);
  }, [read]);
  useEffect(() => void load(), [load]);

  const polling = status !== null && running(status);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  const run = async (action: () => Promise<Result<object>>) => {
    setBusy(true);
    setError(null);
    const r = await action();
    if (r.ok) await load();
    else setError(r.message);
    setBusy(false);
  };
  return { status, error, setError, busy, run };
}

export function PublishError({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </p>
  ) : null;
}

export const selectClass =
  "h-9 w-full rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
