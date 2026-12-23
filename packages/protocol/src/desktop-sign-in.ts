/**
 * Browser sign-in for the desktop app (P11-21, `docs/engineering/DESKTOP_AGENTS.md`): what the
 * app page, the desktop shell, the browser page and the auth server pass to each other.
 */
import { z } from "zod";

export const DESKTOP_IPC_BROWSER_SIGN_IN = "zerocanvas:desktop:browser-sign-in" as const;
/** The page the desktop app opens in the user's browser. */
export const DESKTOP_SIGN_IN_PATH = "/desktop-sign-in" as const;
/** Where that page sends the code, on the app's `127.0.0.1` listener. */
export const DESKTOP_SIGN_IN_CALLBACK_PATH = "/sign-in/callback" as const;

export const desktopSignInProviderSchema = z.enum(["google", "github"]);
export type DesktopSignInProvider = z.infer<typeof desktopSignInProviderSchema>;

/** 32 random bytes, or a SHA-256 digest, as unpadded base64url. */
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const desktopSignInChallengeSchema = secret;

export const desktopSignInRequestSchema = z.object({
  provider: desktopSignInProviderSchema,
  challenge: desktopSignInChallengeSchema,
  state: secret,
  port: z.coerce.number().int().min(1024).max(65535),
});
export type DesktopSignInRequest = z.infer<typeof desktopSignInRequestSchema>;

/** What the desktop shell gives the app page to exchange for a session. */
export const desktopSignInResultSchema = z.strictObject({ code: secret, verifier: secret });
export type DesktopSignInResult = z.infer<typeof desktopSignInResultSchema>;
