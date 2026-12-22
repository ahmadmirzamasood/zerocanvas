/**
 * Security headers for the app origin (SECURITY "CSRF / XSS in app", P10-4). Pure, so the proxy,
 * `next.config.ts` and tests share it.
 *
 * Scripts: only this response's nonce, plus what those scripts load (`'strict-dynamic'`, which
 * covers Next's chunks and the Turnstile loader). No `unsafe-eval` outside `next dev` (React
 * refresh needs it); `'wasm-unsafe-eval'` compiles the design⇄code WASM. Styles allow inline:
 * React `style` attributes and the canvas need it, and CSS can't run script.
 * User content never renders here: Preview and embeds are frames on the usercontent origin.
 * `form-action` is left out on purpose: the MCP consent form redirects through the MCP worker
 * to the client's own redirect URI, which can be any host, and browsers check redirects too.
 */

export type CspOrigins = {
  /** Realtime rooms and the agent (ws/wss), from the room-token response. */
  realtime?: string;
  agent?: string;
  /** Sandboxed Preview and embed frames. */
  usercontent?: string;
};

const TURNSTILE = "https://challenges.cloudflare.com";

/** The origin of a configured URL, or null if it isn't a plain http(s)/ws(s) URL. */
export function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return ["http:", "https:", "ws:", "wss:"].includes(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

export function appCsp(input: { nonce: string; dev: boolean; origins: CspOrigins }): string {
  const { nonce, dev, origins } = input;
  const list = (...xs: (string | null | false | undefined)[]) =>
    [...new Set(xs.filter((x): x is string => Boolean(x)))].join(" ");
  const directives: [string, string][] = [
    ["default-src", "'self'"],
    [
      "script-src",
      list(
        "'self'",
        `'nonce-${nonce}'`,
        "'strict-dynamic'",
        "'wasm-unsafe-eval'",
        dev && "'unsafe-eval'",
        TURNSTILE,
      ),
    ],
    ["style-src", "'self' 'unsafe-inline'"],
    ["img-src", "'self' data: blob: https:"],
    ["media-src", "'self' blob: https:"],
    ["font-src", "'self' data:"],
    [
      "connect-src",
      list(
        "'self'",
        originOf(origins.realtime),
        originOf(origins.agent),
        // `next dev` hot reload.
        dev && "ws:",
      ),
    ],
    ["frame-src", list(originOf(origins.usercontent), TURNSTILE)],
    ["worker-src", "'self' blob:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  if (!dev) directives.push(["upgrade-insecure-requests", ""]);
  return directives.map(([k, v]) => (v ? `${k} ${v}` : k)).join("; ");
}

/** Headers for every app response, pages and API alike (the CSP is set per page by the proxy). */
export function securityHeaders(dev: boolean): { key: string; value: string }[] {
  return [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
    ...(dev
      ? []
      : [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]),
  ];
}
