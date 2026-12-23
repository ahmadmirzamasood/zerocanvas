import { PROVIDER_SIGN_IN_COMMANDS, type ProviderDetectionStatus } from "@zerocanvas/protocol";

const CURSOR_HINT = "Cursor is Grok Build now. Install the Grok CLI and sign in to use it here.";

/** What the user can do about an agent that isn't ready; null when there is nothing. */
export function agentStatusHint(status: ProviderDetectionStatus): string | null {
  if (status.provider === "cursor") return CURSOR_HINT;
  if (!status.installed || status.authenticated) return null;
  if (status.problem === "unsupported") return "ZeroCanvas can't run this agent yet.";
  if (status.problem === "unavailable") {
    return `It is installed but didn't start. Update it, then refresh. ${status.error ?? ""}`.trim();
  }
  const command = PROVIDER_SIGN_IN_COMMANDS[status.provider];
  return command ? `Run "${command}" in a terminal to sign in, then refresh.` : null;
}

export function agentStatusLabel(status: ProviderDetectionStatus): string {
  if (status.provider === "cursor") return "Use Grok Build";
  if (!status.installed) return "Not installed";
  if (status.authenticated) return "Ready";
  if (status.problem === "unsupported") return "Not supported yet";
  if (status.problem === "unavailable") return "Can't start";
  return "Sign in";
}
