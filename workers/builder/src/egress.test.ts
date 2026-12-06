import { describe, expect, it } from "vitest";
import {
  type CachedFont,
  type FontStore,
  gzipped,
  mayFetch,
  outboundHeaders,
  viaFontCache,
  withRetry,
} from "./egress.ts";

/** A font URL in the form Google's stylesheets sometimes use instead of `/s/…` (P9-1a). */
const KIT =
  "https://fonts.gstatic.com/l/font?kit=UcCB3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuLyfU5NJeWUdIOjBeTGbXZdAD2MVsiEuQPQ&skey=c491285d6722e4fa&v=v20";

describe("build egress allowlist", () => {
  it("allows npm packages and Google Fonts", () => {
    for (const url of [
      "https://registry.npmjs.org/next/-/next-16.4.6.tgz",
      "https://registry.npmjs.org/@types%2freact",
      "https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap",
      "https://fonts.gstatic.com/s/inter/v18/a.woff2",
      KIT,
      // Astro's Google provider reads the font list first (P9-1a).
      "https://fonts.google.com/metadata/fonts",
    ])
      expect(mayFetch("GET", url), url).toBe(true);
  });

  it("allows Google's built-on-demand font files only with their own parameters", () => {
    for (const url of [
      "https://fonts.gstatic.com/l/font?kit=abc",
      "https://fonts.gstatic.com/l/font?kit=abc&v=v20",
    ])
      expect(mayFetch("GET", url), url).toBe(true);
    for (const url of [
      "https://fonts.gstatic.com/l/font",
      "https://fonts.gstatic.com/l/font?skey=1&v=v20",
      `${KIT}&leak=1`,
      "https://fonts.gstatic.com/l/font?kit=a&kit=b",
      "https://fonts.gstatic.com/l/font?kit=a%20b",
      "https://fonts.gstatic.com/l/other?kit=abc",
      "https://fonts.gstatic.com/l/font/x?kit=abc",
    ])
      expect(mayFetch("GET", url), url).toBe(false);
    expect(mayFetch("POST", KIT)).toBe(false);
  });

  it("refuses everything else", () => {
    for (const [method, url] of [
      ["GET", "https://example.com/"],
      ["GET", "http://registry.npmjs.org/next"],
      ["GET", "https://registry.npmjs.org:8443/next"],
      ["GET", "https://registry.npmjs.org.evil.com/next"],
      ["GET", "https://registry.npmjs.org/next?leak=1"],
      ["POST", "https://registry.npmjs.org/-/v1/login"],
      ["PUT", "https://registry.npmjs.org/evil"],
      ["GET", "https://fonts.googleapis.com/other"],
      ["GET", "https://fonts.gstatic.com/s/x.woff2?leak=1"],
      ["GET", "https://fonts.google.com/"],
      ["GET", "https://fonts.google.com/metadata/fonts?leak=1"],
      ["GET", "https://fonts.google.com/metadata/icons?key=material_symbols"],
      ["POST", "https://fonts.google.com/metadata/fonts"],
      ["GET", `https://registry.npmjs.org/${"a".repeat(5000)}`],
      ["GET", "http://169.254.169.254/latest/meta-data"],
    ] as const)
      expect(mayFetch(method, url), url).toBe(false);
  });

  it("forwards no credentials or custom headers", () => {
    const out = outboundHeaders(
      new Headers({ authorization: "Bearer x", cookie: "a=b", "x-leak": "1", accept: "*/*" }),
    );
    expect([...out.keys()]).toEqual(["accept"]);
  });
});

describe("withRetry", () => {
  const ok = () => new Response("font");
  const busy = () => new Response("busy", { status: 503 });
  const lost = () => {
    throw new Error("Network connection lost");
  };
  const run = (...answers: (() => Response)[]) => {
    let calls = 0;
    const result = withRetry(async () => (answers[calls++] ?? busy)(), 0);
    return result.then(
      (res) => [res.status, calls],
      (e) => [e.message, calls],
    );
  };

  it("tries again after a lost connection or a server error", async () => {
    expect(await run(lost, busy, ok)).toEqual([200, 3]);
  });

  it("gives the last answer after three tries, and a refusal at once", async () => {
    expect(await run(busy, busy, busy, ok)).toEqual([503, 3]);
    expect(await run(lost, lost, lost, ok)).toEqual(["Network connection lost", 3]);
    expect(await run(() => new Response("", { status: 404 }), ok)).toEqual([404, 1]);
  });
});

describe("viaFontCache", () => {
  const DAY = 86_400_000;
  const CSS = "https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap";
  const FILE = "https://fonts.gstatic.com/s/inter/v20/a.woff2";
  const UA = "Mozilla/5.0 Chrome/104.0.0.0";

  const memory = () => {
    const entries = new Map<string, CachedFont>();
    const store: FontStore = {
      read: async (key) => entries.get(key) ?? null,
      write: async (key, value) => void entries.set(key, value),
    };
    return { store, entries };
  };
  const broken: FontStore = {
    read: () => Promise.reject(new Error("cache down")),
    write: () => Promise.reject(new Error("cache down")),
  };
  const google = (...answers: (() => Response)[]) => {
    let calls = 0;
    const get = async () => {
      const answer = answers[calls++];
      if (!answer) throw new Error("Google was asked more often than expected");
      return answer();
    };
    return { get, calls: () => calls };
  };
  const font =
    (text: string, type = "font/woff2") =>
    () =>
      new Response(text, { headers: { "content-type": type } });
  const status = (code: number) => () => new Response("no", { status: code });
  const unreachable = () => {
    throw new Error("Network connection lost");
  };
  const request = (url: string, init: RequestInit = {}) =>
    new Request(url, { ...init, headers: { "user-agent": UA, ...init.headers } });

  it("asks Google for a font file once, then answers from the copy", async () => {
    const { store } = memory();
    const first = google(font("woff2 bytes"));
    const a = await viaFontCache(request(FILE), store, first.get, 0);
    expect([a.status, await a.text(), a.headers.get("content-type")]).toEqual([
      200,
      "woff2 bytes",
      "font/woff2",
    ]);
    const offline = google();
    const b = await viaFontCache(request(FILE), store, offline.get, 400 * DAY);
    expect([b.status, await b.text(), b.headers.get("content-type")]).toEqual([
      200,
      "woff2 bytes",
      "font/woff2",
    ]);
    expect(offline.calls()).toBe(0);
  });

  it("keeps a stylesheet or the font list for a week, then refreshes it", async () => {
    for (const url of [CSS, "https://fonts.google.com/metadata/fonts"]) {
      const { store } = memory();
      await viaFontCache(request(url), store, google(font("v1", "text/css")).get, 0);
      const cached = google();
      expect(await (await viaFontCache(request(url), store, cached.get, 6 * DAY)).text()).toBe(
        "v1",
      );
      expect(cached.calls()).toBe(0);
      const later = google(font("v2", "text/css"));
      expect(await (await viaFontCache(request(url), store, later.get, 8 * DAY)).text()).toBe("v2");
      expect(later.calls()).toBe(1);
    }
  });

  it("answers from an old copy when Google is unreachable, busy or limiting", async () => {
    for (const failure of [unreachable, status(503), status(429)]) {
      const { store } = memory();
      await viaFontCache(request(CSS), store, google(font("kept", "text/css")).get, 0);
      const res = await viaFontCache(request(CSS), store, google(failure).get, 30 * DAY);
      expect([res.status, await res.text()]).toEqual([200, "kept"]);
    }
  });

  it("passes Google's failure on when there is no copy", async () => {
    const { store } = memory();
    await expect(viaFontCache(request(FILE), store, google(unreachable).get, 0)).rejects.toThrow(
      "Network connection lost",
    );
    expect((await viaFontCache(request(FILE), store, google(status(503)).get, 0)).status).toBe(503);
  });

  it("keeps only whole, successful answers", async () => {
    const { store, entries } = memory();
    await viaFontCache(request(CSS), store, google(status(400)).get, 0);
    await viaFontCache(request(FILE), store, google(status(404)).get, 0);
    await viaFontCache(
      request(FILE, { headers: { range: "bytes=0-9" } }),
      store,
      google(font("part")).get,
      0,
    );
    await viaFontCache(request(FILE, { method: "HEAD" }), store, google(font("")).get, 0);
    await viaFontCache(request(KIT), store, google(font("x".repeat(8_000_001))).get, 0);
    expect(entries.size).toBe(0);
  });

  it("keeps a stylesheet per user agent, since Google tailors it", async () => {
    const { store } = memory();
    await viaFontCache(request(CSS), store, google(font("woff2 css", "text/css")).get, 0);
    const other = google(font("ttf css", "text/css"));
    const res = await viaFontCache(
      request(CSS, { headers: { "user-agent": "curl/8" } }),
      store,
      other.get,
      DAY,
    );
    expect([await res.text(), other.calls()]).toEqual(["ttf css", 1]);
  });

  it("still reaches Google when the cache itself fails", async () => {
    const res = await viaFontCache(request(FILE), broken, google(font("direct")).get, 0);
    expect(await res.text()).toBe("direct");
  });

  it("leaves npm requests alone", async () => {
    const { store, entries } = memory();
    const npm = google(font("tarball", "application/octet-stream"), font("tarball"));
    const url = "https://registry.npmjs.org/next/-/next-16.4.6.tgz";
    await viaFontCache(request(url), store, npm.get, 0);
    await viaFontCache(request(url), store, npm.get, 0);
    expect([entries.size, npm.calls()]).toEqual([0, 2]);
  });
});

describe("gzipped", () => {
  const rows = () => {
    const entries = new Map<string, CachedFont>();
    const store: FontStore = {
      read: async (key) => entries.get(key) ?? null,
      write: async (key, value) => void entries.set(key, value),
    };
    return { store, entries };
  };
  const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

  it("keeps Google's 2.7 MB font list in one row and gives back the same bytes", async () => {
    const { store, entries } = rows();
    const text = JSON.stringify({ familyMetadataList: Array(150_000).fill({ family: "Inter" }) });
    const list = bytes(text);
    expect(list.byteLength).toBeGreaterThan(2_000_000);
    await gzipped(store).write("meta", { type: "application/json", body: list, at: 5 });
    expect(entries.get("meta")?.body.byteLength).toBeLessThan(100_000);
    const back = await gzipped(store).read("meta");
    // Compared as text: a deep comparison of 2.7 MB of bytes takes seconds.
    expect(back && { ...back, body: new TextDecoder().decode(back.body) === text }).toEqual({
      type: "application/json",
      body: true,
      at: 5,
    });
    expect(await gzipped(store).read("missing")).toBeNull();
  });

  it("skips what doesn't fit in a row even compressed", async () => {
    const { store, entries } = rows();
    const noise = new Uint8Array(2_500_000);
    for (let i = 0; i < noise.length; i += 65_536)
      crypto.getRandomValues(noise.subarray(i, i + 65_536));
    await gzipped(store).write("noise", { type: null, body: noise.buffer, at: 0 });
    expect(entries.size).toBe(0);
  });
});
