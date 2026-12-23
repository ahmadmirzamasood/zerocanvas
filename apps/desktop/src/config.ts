/**
 * Configuration and origin-trust helpers for `apps/desktop` (P11-3).
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_DESKTOP_APP_URL = "http://localhost:3000";
/** What an installed app opens. Staging until production is live (P11-20). */
export const INSTALLED_DESKTOP_APP_URL = "https://staging.zerocanvas.app/dashboard";

export type DesktopAppConfig = {
  appUrl: string;
  appOrigin: string;
  serverEntryPath: string;
  smokeCheck: boolean;
};

/**
 * Parses and validates the desktop shell's target ZeroCanvas URL and embedded server path.
 * `resourcesDir` is set only in an installed app, where the server sits next to the app archive.
 */
export function parseDesktopAppConfig(
  env: Record<string, string | undefined>,
  argv: readonly string[] = [],
  baseDir: string = dirname(fileURLToPath(import.meta.url)),
  resourcesDir?: string,
): DesktopAppConfig {
  const rawUrl =
    env.ZEROCANVAS_DESKTOP_APP_URL?.trim() ||
    (resourcesDir ? INSTALLED_DESKTOP_APP_URL : DEFAULT_DESKTOP_APP_URL);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ZEROCANVAS_DESKTOP_APP_URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`ZEROCANVAS_DESKTOP_APP_URL must use http: or https:, got ${parsed.protocol}`);
  }

  const serverEntryPath =
    env.ZEROCANVAS_DESKTOP_SERVER_ENTRY?.trim() ||
    (resourcesDir
      ? join(resourcesDir, "desktop-server", "index.mjs")
      : resolve(baseDir, "../../desktop-server/dist/index.mjs"));

  const smokeCheck = env.ZEROCANVAS_DESKTOP_SMOKE === "1" || argv.includes("--smoke-check");

  return {
    appUrl: parsed.toString(),
    appOrigin: parsed.origin,
    serverEntryPath,
    smokeCheck,
  };
}

/**
 * Verifies that an Electron IPC sender frame URL belongs strictly to the configured app origin.
 * Prevents any navigated foreign page or untrusted iframe from reading the loopback bearer token.
 */
export function isTrustedSenderOrigin(senderUrl: string | undefined, appOrigin: string): boolean {
  if (!senderUrl) return false;
  try {
    const parsed = new URL(senderUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.origin === appOrigin;
  } catch {
    return false;
  }
}

/**
 * Adds the loopback runtime to a page's `connect-src`. The hosted app's CSP stays closed to
 * loopback for everyone else; only this shell knows the runtime's port.
 */
export function allowRuntimeInCsp(policy: string, runtimeOrigins: readonly string[]): string {
  const directives = policy
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean);
  const valuesOf = (name: string) =>
    directives
      .find((d) => d.toLowerCase().split(/\s+/)[0] === name)
      ?.split(/\s+/)
      .slice(1);
  const current = valuesOf("connect-src") ?? valuesOf("default-src");
  if (!current) return policy;
  const allowed = [...current.filter((v) => v !== "'none'"), ...runtimeOrigins];
  return [
    ...directives.filter((d) => !/^connect-src(\s|$)/i.test(d)),
    `connect-src ${allowed.join(" ")}`,
  ].join("; ");
}

/** Allows opening external http(s) URLs in the user's OS browser while rejecting file/js schemes. */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}
