/**
 * Log redaction (SECURITY "Third-party tokens", T7). Code here never logs a token on purpose; this
 * catches the accidental ones: an error from a provider's API that quotes the request, or an
 * object logged whole. Every worker calls `redactLogs()` once when it loads.
 */
const REDACTED = "[redacted]";

const TOKENS: [RegExp, string][] = [
  // Anthropic, GitHub, Vercel, Resend and Polar keys by prefix; PEM keys; JWTs.
  [/\bsk-ant-[\w-]{8,}/g, REDACTED],
  [/\b(?:gh[pousr]_|github_pat_)[\w.-]{8,}/g, REDACTED],
  [/\b(?:vc[a-z]_|re_|polar_[a-z]+_|whsec_)\w{16,}/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g, REDACTED],
  // Headers, and fields that always hold a credential, in text, JSON or a query string.
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b((?:set-)?cookie["']?\s*[:=]\s*["']?)[^"'\n]+/gi, `$1${REDACTED}`],
  [
    /\b((?:access|refresh|id|installation)_?token|client_?secret|private_?key|api_?key|password)([\\"'\s]*[:=][\\"'\s]*)[^\s"'\\&,}]+/gi,
    `$1$2${REDACTED}`,
  ],
];

export function redact(text: string): string {
  return TOKENS.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
}

/** The value itself when there is nothing to hide, else a redacted copy. */
function clean(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value !== "object" || value === null) return value;
  const text =
    value instanceof Error
      ? [value.stack ?? String(value), ...(value.cause ? [String(value.cause)] : [])].join("\n")
      : json(value);
  const out = redact(text);
  return out === text ? value : out;
}

function json(value: object): string {
  try {
    // JSON skips what an Error holds, and errors are often nested in logged objects.
    return JSON.stringify(value, (_k, v) => (v instanceof Error ? String(v) : v)) ?? "";
  } catch {
    return String(value);
  }
}

const METHODS = ["debug", "info", "log", "warn", "error"] as const;
const patched = new WeakSet<object>();

/** Redacts everything this isolate logs from now on. Calling it again changes nothing. */
export function redactLogs(target: Pick<Console, (typeof METHODS)[number]> = console): void {
  if (patched.has(target)) return;
  patched.add(target);
  for (const method of METHODS) {
    const write = target[method].bind(target);
    target[method] = (...args: unknown[]) => write(...args.map(clean));
  }
}
