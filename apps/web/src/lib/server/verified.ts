import type { WorkspaceContext } from "@zerocanvas/auth";
import { ApiFailure } from "./api";

/**
 * Publishing, MCP grants and the trial need a verified email address (SECURITY "Abuse / cost").
 * Password sign-ups can't sign in before verifying, but an OAuth provider may vouch for an
 * address without verifying it, so this is checked where it matters, not only at sign-in.
 */
export function requireVerifiedEmail(ctx: Pick<WorkspaceContext, "user">, action: string) {
  if (ctx.user.emailVerified !== true)
    throw new ApiFailure(
      "EMAIL_NOT_VERIFIED",
      `Verify your email address to ${action}; the link is in your inbox.`,
      403,
    );
}
