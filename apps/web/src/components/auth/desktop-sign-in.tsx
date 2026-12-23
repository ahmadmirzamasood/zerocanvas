"use client";

import {
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_SIGN_IN_CALLBACK_PATH,
  DESKTOP_SIGN_IN_PATH,
  type DesktopSignInRequest,
} from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { useEffect, useRef, useState } from "react";
import { authClient, authErrorMessage } from "@/lib/auth-client";

const UNREACHABLE = "We couldn't reach ZeroCanvas. Check your connection and try again.";

/**
 * The browser half of desktop sign-in. Goes straight to the provider when signed out; once signed
 * in, the user confirms which account the app gets.
 */
export function DesktopSignIn({
  request,
  email,
  failed,
}: {
  request: DesktopSignInRequest;
  email: string | null;
  failed: boolean;
}) {
  const [pending, setPending] = useState(false);
  // Disabled until hydrated, so an early click isn't lost (P11-17).
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const disabled = !hydrated || pending;
  const [error, setError] = useState<string | null>(
    failed ? "That sign-in didn't work. Try again." : null,
  );
  const started = useRef(false);

  const run = async (action: () => Promise<{ status?: number; message?: string } | null>) => {
    setPending(true);
    setError(null);
    const problem = await action().catch(() => ({ message: UNREACHABLE }));
    // On success the browser is already leaving this page.
    if (problem) {
      setError(authErrorMessage(problem));
      setPending(false);
    }
  };

  const { provider } = request;
  const chooseAccount = () =>
    run(async () => {
      // An emailed link is for one account.
      if (provider === "email") return null;
      const query = new URLSearchParams({ ...request, port: String(request.port) });
      const here = `${DESKTOP_SIGN_IN_PATH}?${query}`;
      const { error } = await authClient.signIn.social({
        provider,
        callbackURL: here,
        errorCallbackURL: `${here}&failed=1`,
      });
      return error;
    });

  const openApp = () =>
    run(async () => {
      const { data, error } = await authClient.$fetch<{ code: string }>("/desktop/authorize", {
        method: "POST",
        body: { challenge: request.challenge },
      });
      if (error) return error;
      const query = new URLSearchParams({ code: data.code, state: request.state });
      window.location.replace(
        `http://${DESKTOP_LOOPBACK_HOST}:${request.port}${DESKTOP_SIGN_IN_CALLBACK_PATH}?${query}`,
      );
      return null;
    });

  // biome-ignore lint/correctness/useExhaustiveDependencies: starts once, when the page opens.
  useEffect(() => {
    if (email || failed || started.current) return;
    started.current = true;
    void chooseAccount();
  }, []);

  return (
    <>
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to the desktop app</h1>
        <p className="text-sm text-muted-foreground">
          {email ? (
            <>
              The ZeroCanvas app on this computer will be signed in as <strong>{email}</strong>.
              Continue only if you started this from the app.
            </>
          ) : (
            `Continue with ${request.provider === "google" ? "Google" : "GitHub"} to sign in.`
          )}
        </p>
      </div>
      <div className="grid gap-2">
        {email ? (
          <Button type="button" disabled={disabled} onClick={openApp}>
            Continue to the app
          </Button>
        ) : null}
        {provider === "email" ? null : (
          <Button type="button" variant="outline" disabled={disabled} onClick={chooseAccount}>
            {email ? "Use another account" : "Continue"}
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}
