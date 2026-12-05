import { describe, expect, it } from "vitest";
import { appCsp, originOf, securityHeaders } from "./csp";

const origins = {
  realtime: "wss://rt.zerocanvas.com/rooms",
  agent: "wss://agent.zerocanvas.com",
  usercontent: "https://zerocanvas-usercontent.site/preview",
};

const directives = (csp: string) =>
  Object.fromEntries(
    csp.split("; ").map((d) => {
      const [k, ...v] = d.split(" ");
      return [k, v];
    }),
  );

describe("app CSP (SECURITY: CSRF / XSS in app)", () => {
  it("allows scripts only by nonce, never eval in production, and no framing", () => {
    const d = directives(appCsp({ nonce: "abc123", dev: false, origins }));
    expect(d["script-src"]).toContain("'nonce-abc123'");
    expect(d["script-src"]).toContain("'strict-dynamic'");
    expect(d["script-src"]).not.toContain("'unsafe-inline'");
    expect(d["script-src"]).not.toContain("'unsafe-eval'");
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["base-uri"]).toEqual(["'self'"]);
    expect(d["upgrade-insecure-requests"]).toEqual([]);
  });

  it("names only the configured worker and usercontent origins", () => {
    const d = directives(appCsp({ nonce: "n", dev: false, origins }));
    expect(d["connect-src"]).toEqual([
      "'self'",
      "wss://rt.zerocanvas.com",
      "wss://agent.zerocanvas.com",
    ]);
    expect(d["frame-src"]).toEqual([
      "https://zerocanvas-usercontent.site",
      "https://challenges.cloudflare.com",
    ]);
    const bare = directives(appCsp({ nonce: "n", dev: false, origins: { agent: "javascript:x" } }));
    expect(bare["connect-src"]).toEqual(["'self'"]);
  });

  it("relaxes only what next dev needs", () => {
    const d = directives(appCsp({ nonce: "n", dev: true, origins }));
    expect(d["script-src"]).toContain("'unsafe-eval'");
    expect(d["connect-src"]).toContain("ws:");
    expect(d["upgrade-insecure-requests"]).toBeUndefined();
  });

  it("sends nosniff, DENY framing and HSTS outside dev", () => {
    const keys = (dev: boolean) => securityHeaders(dev).map((h) => h.key);
    expect(keys(false)).toEqual(
      expect.arrayContaining([
        "X-Content-Type-Options",
        "X-Frame-Options",
        "Strict-Transport-Security",
      ]),
    );
    expect(keys(true)).not.toContain("Strict-Transport-Security");
    expect(originOf("not a url")).toBeNull();
  });
});
