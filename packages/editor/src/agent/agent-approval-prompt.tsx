"use client";

import {
  type AgentApprovalDecision,
  type AgentProvider,
  PROVIDER_DISPLAY_NAMES,
} from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import type { AgentApproval } from "../host.ts";

export type AgentApprovalPromptProps = {
  approval: AgentApproval;
  provider: AgentProvider;
  onRespond: (requestId: string, decision: AgentApprovalDecision) => void;
};

/** Asks before an agent does something its own settings don't already allow. */
export function AgentApprovalPrompt({ approval, provider, onRespond }: AgentApprovalPromptProps) {
  const answer = (label: string, decision: AgentApprovalDecision, primary = false) => (
    <Button
      type="button"
      size="sm"
      variant={primary ? "default" : "outline"}
      className="h-6 px-2 text-[11px]"
      onClick={() => onRespond(approval.requestId, decision)}
    >
      {label}
    </Button>
  );
  return (
    <div
      role="alert"
      className="grid gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
      data-testid="agent-approval"
    >
      <p className="font-medium text-foreground">
        {PROVIDER_DISPLAY_NAMES[provider]} asks for permission
      </p>
      <p className="break-words text-foreground">{approval.title}</p>
      {approval.detail ? (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-1.5 text-[11px] text-muted-foreground">
          {approval.detail}
        </pre>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        {answer("Allow", "approve", true)}
        {approval.canAlwaysAllow ? answer("Always allow", "approve-always") : null}
        {answer("Deny", "deny")}
      </div>
    </div>
  );
}
