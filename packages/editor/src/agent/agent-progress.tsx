"use client";

import { type AgentProvider, PROVIDER_DISPLAY_NAMES } from "@zerocanvas/protocol";
import { CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { type AgentActivity, formatElapsed, toolStepLabel } from "./agent-activity.ts";

const VISIBLE_STEPS = 5;

export type AgentProgressProps = {
  activity: AgentActivity;
  provider: AgentProvider;
  /** Fixed clock for deterministic tests; defaults to live wall clock. */
  nowMs?: number;
};

export function AgentProgress({ activity, provider, nowMs }: AgentProgressProps) {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (nowMs !== undefined) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [nowMs]);

  const name = PROVIDER_DISPLAY_NAMES[provider];
  const headline = {
    waiting: `Waiting for ${name} to respond`,
    thinking: `${name} is thinking`,
    working: `${name} is working`,
    writing: `${name} is writing a reply`,
  }[activity.phase];
  const hidden = Math.max(0, activity.steps.length - VISIBLE_STEPS);

  return (
    <section
      aria-label="Agent progress"
      className="grid gap-1.5 rounded-md border bg-muted/30 px-2.5 py-2 text-xs"
      data-testid="agent-progress"
    >
      <div className="flex items-center gap-1.5">
        <LoaderCircleIcon
          className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
          aria-hidden
        />
        <span role="status" className="min-w-0 flex-1 font-medium text-foreground">
          {headline}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {formatElapsed((nowMs ?? tick) - activity.startedAtMs)}
        </span>
      </div>
      {activity.steps.length > 0 ? (
        <ol className="grid gap-1 text-muted-foreground">
          {hidden > 0 ? (
            <li className="pl-5">
              {hidden} earlier {hidden === 1 ? "step" : "steps"}
            </li>
          ) : null}
          {activity.steps.slice(-VISIBLE_STEPS).map((step) => (
            <li key={step.id} className="flex items-center gap-1.5">
              <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
                {step.status === "completed" ? (
                  <CheckIcon className="size-3" />
                ) : step.status === "failed" ? (
                  <XIcon className="size-3 text-destructive" />
                ) : (
                  <span className="size-1.5 rounded-full bg-foreground motion-safe:animate-pulse" />
                )}
              </span>
              <span className={step.status === "running" ? "text-foreground" : undefined}>
                {toolStepLabel(step.toolName)}
                {step.status === "failed" ? " (failed)" : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
