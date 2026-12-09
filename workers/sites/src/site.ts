/**
 * Temporary links (PRD F20, P9-2): `<slug>-<id>.<sites domain>` served from a build in R2.
 * Everything a visitor gets says `noindex`. Nothing here can reach the app or its database.
 */
import {
  checkSitePassword,
  hasSiteAccess,
  SITE_HOST,
  siteAccess,
  siteKey,
  siteRecord,
  takedownKey,
} from "@zerocanvas/protocol";

import { appOrigin } from "./preview.ts";
import { REVIEW_PATH, reviewScript, reviewTag } from "./review.ts";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
};

const ABUSE = "mailto:abuse@zerocanvas.app?subject=Report%20a%20site&body=";

/** The link a request is for, or null when the host is the worker's own. */
export function siteHost(url: URL, domain: string | undefined): string | null {
  const host =
    domain && url.hostname.endsWith(`.${domain}`) && url.hostname.slice(0, -domain.length - 1);
  return host && SITE_HOST.test(host) ? host : null;
}

const headers = (more: Record<string, string> = {}) => ({
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cache-control": "private, no-cache",
  ...more,
});

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;color:#18181b;background:#fafafa}
main{width:min(360px,calc(100vw - 48px))}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:#52525b}
label{display:block;font-size:14px;font-weight:500;margin-bottom:6px}
input,button{box-sizing:border-box;width:100%;height:44px;font:inherit;border-radius:8px}
input{border:1px solid #a1a1aa;padding:0 12px;background:#fff;margin-bottom:12px}
button{border:0;background:#18181b;color:#fff;font-weight:500;cursor:pointer}
input:focus-visible,button:focus-visible{outline:2px solid #4f46e5;outline-offset:2px}
.error{color:#b91c1c}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";
  return new Response(html, {
    status,
    headers: headers({ "content-type": TYPES.html ?? "", "content-security-policy": csp }),
  });
}

const passwordPage = (status: number, error = "") =>
  page(
    status,
    "This site is private",
    `<p>Enter the password you were given to see it.</p>${error && `<p class="error" role="alert">${error}</p>`}<form method="post"><label for="p">Password</label><input id="p" name="password" type="password" required autofocus autocomplete="current-password"><button>Open site</button></form>`,
  );

async function unlock(request: Request, env: Env, host: string, hash: string): Promise<Response> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const { success } = await env.PASSWORD_LIMIT.limit({ key: `${host}:${ip}` });
  if (!success) return passwordPage(429, "Too many tries. Wait a minute, then try again.");
  const form = await request.formData().catch(() => null);
  const password = form?.get("password");
  if (typeof password !== "string" || !(await checkSitePassword(password.slice(0, 200), hash)))
    return passwordPage(401, "That password isn't right.");
  const url = new URL(request.url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 303,
    headers: headers({
      location: url.pathname + url.search,
      "set-cookie": `zc_access=${await siteAccess(host, hash)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax${secure}`,
    }),
  });
}

const badge = (site: string) =>
  `<div style="all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647;font:12px/1 system-ui,sans-serif;background:#18181b;border-radius:8px;padding:10px 12px"><a style="color:#fff;text-decoration:none" href="https://zerocanvas.app" rel="nofollow noopener" target="_blank">Made with ZeroCanvas</a><a style="color:#d4d4d8;margin-left:10px" href="${ABUSE}${encodeURIComponent(site)}">Report</a></div>`;

export async function serveSite(request: Request, env: Env, host: string): Promise<Response> {
  const [stored, takedown] = await Promise.all([
    env.CONFIG.get(siteKey(host), { type: "json", cacheTtl: 30 }),
    env.CONFIG.get(takedownKey(host), { cacheTtl: 30 }),
  ]);
  if (takedown !== null)
    return page(451, "This site was taken down", "<p>It broke ZeroCanvas's rules.</p>");
  const site = siteRecord.safeParse(stored).data;
  if (!site || site.expiresAt <= Date.now())
    return page(
      404,
      "This link isn't available",
      "<p>It may have expired. Ask the person who sent it for a new one.</p>",
    );

  if (
    site.passwordHash &&
    !(await hasSiteAccess(request.headers.get("cookie"), host, site.passwordHash))
  )
    return request.method === "POST"
      ? unlock(request, env, host, site.passwordHash)
      : passwordPage(401);
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed", { status: 405, headers: headers() });

  const root = `ws/${site.workspaceId}/builds/${site.buildId}/site`;
  const url = new URL(request.url);
  const app = site.reviewKey ? appOrigin(env) : null;
  if (app && url.pathname === REVIEW_PATH)
    return new Response(reviewScript, { headers: headers({ "content-type": TYPES.js ?? "" }) });
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");
  } catch {
    path = "404";
  }
  // Next.js writes about.html, Astro about/index.html.
  const tries = path ? [path, `${path}.html`, `${path}/index.html`] : ["index.html"];
  for (const [i, name] of [...tries, "404.html"].entries()) {
    // Pages also hold the badge and the feedback box, which change without a new build.
    const html = name.endsWith(".html");
    const file = await env.FILES.get(`${root}/${name}`, {
      onlyIf: html ? new Headers() : request.headers,
    });
    if (!file) continue;
    if (!("body" in file))
      return new Response(null, { status: 304, headers: headers({ etag: file.httpEtag }) });
    const type = TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
    const res = new Response(file.body, {
      status: i === tries.length ? 404 : 200,
      headers: headers({ "content-type": type, ...(html ? {} : { etag: file.httpEtag }) }),
    });
    const extra =
      (site.badge ? badge(url.origin) : "") +
      (app && site.reviewKey ? reviewTag(app, site.reviewKey) : "");
    if (!extra || type !== TYPES.html) return res;
    return new HTMLRewriter()
      .on("body", { element: (e) => void e.append(extra, { html: true }) })
      .transform(res);
  }
  return page(404, "Page not found", '<p><a href="/">Go to the home page</a></p>');
}
