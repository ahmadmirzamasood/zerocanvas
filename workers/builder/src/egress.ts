/**
 * What a build may download (SECURITY "Build sandbox", T5): npm packages, and the Google Fonts
 * files `next/font` and Astro Fonts fetch at build time (Astro reads Google's font list first). Read-only, no query on the registry and
 * a short URL, so a build has nowhere to send data.
 */
export const EGRESS_HOSTS = [
  "registry.npmjs.org",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.google.com",
] as const;

const MAX_URL = 4096;

export function mayFetch(method: string, href: string): boolean {
  if ((method !== "GET" && method !== "HEAD") || href.length > MAX_URL) return false;
  const url = new URL(href);
  if (url.protocol !== "https:" || (url.port && url.port !== "443")) return false;
  if (url.hostname === "registry.npmjs.org") return url.search === "";
  if (url.hostname === "fonts.googleapis.com") return url.pathname === "/css2";
  if (url.hostname === "fonts.gstatic.com")
    return (url.pathname.startsWith("/s/") && url.search === "") || isFontKit(url);
  if (url.hostname === "fonts.google.com")
    return url.pathname === "/metadata/fonts" && url.search === "";
  return false;
}

/**
 * Google's stylesheets sometimes point at a font file built on demand, `/l/font?kit=…`, instead
 * of a stored one under `/s/` (P9-1a). Only Google's own parameters, once each.
 */
const KIT_PARAMS = new Set(["kit", "skey", "v"]);

function isFontKit(url: URL): boolean {
  if (url.pathname !== "/l/font") return false;
  const seen = new Set<string>();
  for (const [name, value] of url.searchParams) {
    if (!KIT_PARAMS.has(name) || seen.has(name) || !/^[\w.-]+$/.test(value)) return false;
    seen.add(name);
  }
  return seen.has("kit");
}

/** Only these request headers leave the sandbox. Google picks the font format by user agent. */
const HEADERS = ["accept", "user-agent", "range"];

export function outboundHeaders(from: Headers): Headers {
  const out = new Headers();
  for (const name of HEADERS) {
    const value = from.get(name);
    if (value && value.length <= 400) out.set(name, value);
  }
  return out;
}

/** Up to three tries: a build that can't download one font fails as a whole. */
export async function withRetry(get: () => Promise<Response>, waitMs = 500): Promise<Response> {
  for (let left = 2; ; left--) {
    try {
      const res = await get();
      if (res.status < 500 || !left) return res;
      await res.body?.cancel();
    } catch (e) {
      if (!left) throw e;
    }
    await new Promise((done) => setTimeout(done, waitMs));
  }
}

/** A Google Fonts answer kept for later builds (P9-1a). Only whole 200 answers are kept. */
export type CachedFont = { type: string | null; body: ArrayBuffer; at: number };

export type FontStore = {
  read(key: string): Promise<CachedFont | null>;
  write(key: string, value: CachedFont): Promise<void>;
};

/**
 * Stylesheets name the current font versions and the font list grows, so both are asked for
 * again after a week.
 */
const STYLESHEET_MS = 7 * 86_400_000;
/** Held in memory while it's kept; Google's font list, the largest answer, is 2.7 MB. */
const MAX_CACHED = 8_000_000;

/** Null for what isn't kept: npm, partial or HEAD requests. */
function fontKey(request: Request): string | null {
  if (request.method !== "GET" || request.headers.has("range")) return null;
  const url = new URL(request.url);
  if (url.hostname === "fonts.gstatic.com") return `file ${url.href}`;
  if (url.hostname === "fonts.google.com") return `list ${url.href}`;
  if (url.hostname !== "fonts.googleapis.com") return null;
  // Google writes a different stylesheet for each browser, so the key has what it was sent.
  const sent = outboundHeaders(request.headers);
  return `css ${sent.get("user-agent") ?? ""}\n${sent.get("accept") ?? ""}\n${url.href}`;
}

const answer = (font: CachedFont) =>
  new Response(font.body, { headers: font.type ? { "content-type": font.type } : {} });

/**
 * A build fails when one font can't be downloaded, so a font fetched once is kept: font files
 * never change, and a kept stylesheet stands in when Google is unreachable, busy or limiting us.
 * The cache only helps: when it fails, Google is asked as if it weren't there.
 */
export async function viaFontCache(
  request: Request,
  store: FontStore,
  get: () => Promise<Response>,
  now = Date.now(),
): Promise<Response> {
  const key = fontKey(request);
  if (!key) return get();
  const kept = await store.read(key).catch(() => null);
  if (kept && (key.startsWith("file ") || now - kept.at < STYLESHEET_MS)) return answer(kept);
  let res: Response;
  try {
    res = await get();
  } catch (e) {
    if (kept) return answer(kept);
    throw e;
  }
  if (kept && (res.status >= 500 || res.status === 429)) {
    await res.body?.cancel();
    return answer(kept);
  }
  if (res.status !== 200) return res;
  const body = await res.arrayBuffer();
  if (body.byteLength <= MAX_CACHED)
    await store
      .write(key, { type: res.headers.get("content-type"), body, at: now })
      .catch(() => {});
  return new Response(body, { headers: res.headers });
}

/** A Durable Object row holds up to 2 MB. */
const MAX_ROW = 1_900_000;

const through = (body: ArrayBuffer, stream: CompressionStream | DecompressionStream) =>
  new Response(new Blob([body]).stream().pipeThrough(stream)).arrayBuffer();

/**
 * Keeps bodies gzipped: Google's font list is 2.7 MB as JSON and about 150 KB compressed. What
 * doesn't fit in a row even then isn't kept.
 */
export function gzipped(rows: FontStore): FontStore {
  return {
    async read(key) {
      const row = await rows.read(key);
      return row && { ...row, body: await through(row.body, new DecompressionStream("gzip")) };
    },
    async write(key, font) {
      const body = await through(font.body, new CompressionStream("gzip"));
      if (body.byteLength <= MAX_ROW) await rows.write(key, { ...font, body });
    },
  };
}
