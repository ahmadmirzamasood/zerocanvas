/**
 * `/.well-known/security.txt` (RFC 9116, SECURITY §5). The contact comes from
 * `ZEROCANVAS_SECURITY_CONTACT` (a `mailto:` or `https:` URI); without it, the policy page is the
 * contact. `Expires` moves with the calendar, 6 months ahead from the start of this month, so the
 * file never goes stale while it stays readable for caches.
 */
export function securityContact(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(value) ? value : null;
}

export function securityTxt(input: { appUrl: string; contact: string | null; now: Date }) {
  const base = new URL(input.appUrl).origin;
  const expires = new Date(Date.UTC(input.now.getUTCFullYear(), input.now.getUTCMonth() + 6, 1));
  return [
    `Contact: ${input.contact ?? `${base}/security`}`,
    `Expires: ${expires.toISOString()}`,
    "Preferred-Languages: en",
    `Canonical: ${base}/.well-known/security.txt`,
    `Policy: ${base}/security`,
    "",
  ].join("\n");
}
