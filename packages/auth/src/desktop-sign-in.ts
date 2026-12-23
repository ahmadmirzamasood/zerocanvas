/**
 * Hands a browser sign-in to the desktop app (P11-21), following RFC 8252 with PKCE.
 *
 * The browser, already signed in, trades the app's challenge for a one-time code and passes it to
 * the app's loopback listener. The app proves it started the sign-in with the matching verifier and
 * gets a session of its own, so the browser's session token never leaves the browser.
 */
import { desktopSignInChallengeSchema, desktopSignInResultSchema } from "@zerocanvas/protocol";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";

const CODE_LIFETIME_MS = 2 * 60 * 1000;
const grantSchema = z.object({ userId: z.string(), challenge: desktopSignInChallengeSchema });

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return base64Url(new Uint8Array(digest));
}

/** Only the code's hash is stored. */
const identifierFor = async (code: string) => `desktop-sign-in:${await sha256(code)}`;

const refused = () =>
  new APIError("BAD_REQUEST", { message: "This sign-in has expired. Start again from the app." });

export const desktopSignIn = () =>
  ({
    id: "desktop-sign-in",
    endpoints: {
      authorizeDesktop: createAuthEndpoint(
        "/desktop/authorize",
        {
          method: "POST",
          body: z.strictObject({ challenge: desktopSignInChallengeSchema }),
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const code = base64Url(crypto.getRandomValues(new Uint8Array(32)));
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: await identifierFor(code),
            value: JSON.stringify({
              userId: ctx.context.session.user.id,
              challenge: ctx.body.challenge,
            }),
            expiresAt: new Date(Date.now() + CODE_LIFETIME_MS),
          });
          return ctx.json({ code });
        },
      ),
      exchangeDesktopCode: createAuthEndpoint(
        "/desktop/exchange",
        { method: "POST", body: desktopSignInResultSchema },
        async (ctx) => {
          // Consumed before it is checked, so a code gets one attempt.
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            await identifierFor(ctx.body.code),
          );
          if (!stored || stored.expiresAt < new Date()) throw refused();
          const grant = grantSchema.parse(JSON.parse(stored.value));
          if ((await sha256(ctx.body.verifier)) !== grant.challenge) throw refused();
          const user = await ctx.context.internalAdapter.findUserById(grant.userId);
          if (!user) throw refused();
          const session = await ctx.context.internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ ok: true });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
