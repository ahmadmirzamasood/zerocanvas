import { getCloudflareContext } from "@opennextjs/cloudflare";
import { type NextRequest, NextResponse } from "next/server";
import { appCsp } from "@/lib/csp";

/**
 * A fresh nonce and CSP for every page (SECURITY "CSRF / XSS in app"). Next reads the nonce from
 * the request's CSP header and puts it on its own scripts; pages render dynamically for it.
 */
export async function proxy(request: NextRequest) {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const { env } = await getCloudflareContext({ async: true });
  const vars = env as unknown as Record<string, string | undefined>;
  const csp = appCsp({
    nonce,
    dev: process.env.NODE_ENV === "development",
    origins: {
      realtime: vars.ZEROCANVAS_REALTIME_URL,
      agent: vars.ZEROCANVAS_AGENT_URL,
      usercontent: vars.ZEROCANVAS_USERCONTENT_URL,
    },
  });
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: API responses are JSON and get the static headers from next.config.ts.
      source: "/((?!api|_next/static|_next/image|favicon.ico|.well-known).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
