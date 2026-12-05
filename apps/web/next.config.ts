import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";
import { securityHeaders } from "./src/lib/csp";

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: [
    "@zerocanvas/ui",
    "@zerocanvas/auth",
    "@zerocanvas/db",
    "@zerocanvas/emails",
    "@zerocanvas/protocol",
    "@zerocanvas/model",
    "@zerocanvas/billing",
    "@zerocanvas/ops",
    "@zerocanvas/crdt",
    "@zerocanvas/sync",
    "@zerocanvas/editor",
    "@zerocanvas/codeview",
    "@zerocanvas/renderer",
    "@zerocanvas/layout",
    "@zerocanvas/compiler-wasm",
    "@zerocanvas/integrations",
  ],
  poweredByHeader: false,
  // Every response, pages and API (P10-4); each page's CSP comes from src/proxy.ts.
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders(process.env.NODE_ENV === "development") },
    ];
  },
};

export default nextConfig;

// Gives `next dev` access to Cloudflare bindings (D1, R2, KV, Queues, DO) through Miniflare.
initOpenNextCloudflareForDev();
