import { enabledOAuthProviders } from "@zerocanvas/auth";
import { desktopSignInRequestSchema } from "@zerocanvas/protocol";
import type { Metadata } from "next";
import { DesktopSignIn } from "@/components/auth/desktop-sign-in";
import { getServerContext } from "@/lib/server/context";
import { getSession } from "@/lib/server/session";

export const metadata: Metadata = {
  title: "Sign in to the desktop app · ZeroCanvas",
  referrer: "no-referrer",
};

/** Opened in the user's browser by the desktop app (P11-21). */
export default async function DesktopSignInPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await props.searchParams;
  const request = desktopSignInRequestSchema.safeParse(params);
  const { authEnv } = await getServerContext();
  if (!request.success || !enabledOAuthProviders(authEnv).includes(request.data.provider))
    return (
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">This link doesn't work</h1>
        <p className="text-sm text-muted-foreground">
          Go back to the ZeroCanvas app and start signing in again.
        </p>
      </div>
    );
  const session = await getSession();
  return (
    <DesktopSignIn
      request={request.data}
      email={session?.user.email ?? null}
      failed={params.failed !== undefined}
    />
  );
}
