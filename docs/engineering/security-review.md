# Security review (P10-4)

2026-12-05. A pass over every control in `docs/engineering/SECURITY.md` §3, and the threat table rows it rests on, before public beta. For each control: what is built, the evidence (a test that fails if the control breaks), and what was found and fixed. Live checks that need the owner's accounts are named as blocked, not passed.

## Checklist

| Control | Status | Evidence |
| --- | --- | --- |
| Repository layer requires `workspaceId` | Done (P1-1) | Biome `noRestrictedImports`; `e2e/isolation.spec.ts` (T1) |
| Room tokens: HMAC, 5 minutes, bound to user, project, role | Done (P2-5) | `workers/realtime/src/room.integration.test.ts` (T2) |
| **CSP and security headers on app, usercontent and sites origins** | **Fixed in P10-4** (app origin had none) | see "Headers" below; `apps/web/src/lib/csp.test.ts`, `e2e/security-headers.spec.ts` |
| Sandboxed iframes for user code; postMessage origin and schema checks both ways | Done (P5-7, P6-5), reviewed | `e2e/editor-preview.spec.ts`, `e2e/editor-embeds.spec.ts` (T3); see "Frames and messages" |
| Build container: no secrets, egress allowlist, limits | Done (P9-1) | `workers/builder/test/sandbox.container.test.ts` (T5, CI) |
| Upload pipeline: sniffing, SVG sanitizer, size limits, sandbox CSP | Done (P5-4) | T4 tests in `packages/integrations/src/assets`, `e2e/assets-upload.spec.ts` |
| Token encryption, rotation, no tokens in logs | Done (P9-6) | T7 tests in `packages/integrations/src/secrets`, `packages/protocol/src/redact.ts` |
| Agent and MCP tool allowlist; no publish, billing or delete-project tools; per-turn budgets | Done (P7), reviewed | `packages/agent-tools/src/index.test.ts` ("offers nothing that publishes, bills, deletes projects or writes code"), `workers/mcp/src/mcp.integration.test.ts` (the MCP `tools/list` has no publish, deploy, GitHub, Vercel, billing or delete-project tool), `workers/agent/src/loop.test.ts` (tool-call and op budgets), T8 |
| Webhook signature verification and idempotency | Done (P10-1) | `apps/web/src/lib/server/billing.test.ts`, `e2e/billing.spec.ts` (T10) |
| **Rate limits on auth, uploads, agent, MCP, builds, exports** | **Gaps fixed in P10-4** (uploads had none; code export had none; export caps could be stepped around) | see "Rate limits" |
| **Turnstile on signup; email verification gating** | **Gating fixed in P10-4** (only the trial checked it) | see "Verification" |
| Temp link takedown and abuse reporting | Done (P9-2) | T6; `docs/runbooks/takedown.md` |
| **Audit log for publish, integrations, MCP grants, billing, deletions** | Done; **MCP revoke added in P10-4** | see "Audit log" |
| Backups and restore runbook | Done (P10-7), staging drill blocked | `docs/runbooks/backups-and-monitoring.md` |
| `security.txt` and disclosure policy (§5) | **Added in P10-4** | `/.well-known/security.txt`, `/security`; `apps/web/src/lib/security-txt.test.ts` |

## Headers

Three origins, three policies:

- **App** (`app.zerocanvas.app`), new:
  - `apps/web/src/proxy.ts` gives every page a fresh nonce and a CSP from `apps/web/src/lib/csp.ts`.
  - **Scripts:** only nonce'd scripts run, plus what they load (`'strict-dynamic'`), and `'wasm-unsafe-eval'` for the compiler. There is no `unsafe-inline`, and `unsafe-eval` is allowed only under `next dev`.
  - **Other directives:** `object-src 'none'`, `base-uri 'self'` and `frame-ancestors 'none'`. Frames are allowed only from the usercontent origin and Turnstile. Connections are allowed only to the app, realtime and agent origins. `upgrade-insecure-requests` is set outside dev.
  - Next.js puts the nonce on its own scripts. Pages render dynamically for it (`connection()` in the root layout).
  - `next.config.ts` adds `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` and COOP to every response, API included. HSTS (2 years, `includeSubDomains`) is added outside dev.
  - Styles allow inline: React `style` attributes need it, and CSS can't run script.
  - `form-action` is left out on purpose. The MCP consent form redirects through the MCP worker to the client's own redirect URI, which can be any host, and browsers check form redirects against `form-action`.
- **Usercontent** (Preview and embed shells, `workers/sites`): unchanged.
  - **Preview:** `sandbox allow-scripts`, no network, `form-action 'none'` and `base-uri 'none'`, and it can be framed only by the app.
  - **Embed shell:** sandboxed, and it holds nothing worth framing.
  - **Uploaded files:** served with `Content-Security-Policy: sandbox` and `nosniff`.
- **Sites** (temp links, `*.zerocanvas.site`): unchanged.
  - Customers' own sites, so no CSP (it would break their embeds). They are on a separate registrable domain with `noindex`, `nosniff` and `strict-origin-when-cross-origin`.
  - The password page has its own strict CSP with `frame-ancestors 'none'`.

## Frames and messages

- **Preview:** the editor accepts a message only from its own frame's window, with origin `"null"` (sandboxed), parsed by `previewFrameMessage` (zod). The frame accepts only `parent` from the app origin and checks each field's type.
- **The editor's `postMessage(…, "*")` (accepted):** the editor's render payload goes to its own iframe with target `"*"`, because a sandboxed frame's origin is opaque and can't be named. This is safe because:
  - the frame has no network;
  - it intercepts link clicks instead of navigating;
  - `form-action 'none'` stops form navigation;
  - the editor sends only after the frame's own `ready` message.
- **Embeds** get their markup through the URL fragment, not messages.

## Rate limits

| Surface | Limit | Where | Evidence |
| --- | --- | --- | --- |
| Auth | Sign-in 10/min, sign-up, magic link, reset and verification 5/min, social 20/min, per IP (D1 store) | `packages/auth/src/auth.ts` | `packages/auth/src/auth.test.ts` ("limits sign-up attempts per IP") |
| Uploads (**new**) | 200 files per workspace and hour, across uploads, replayed upload links and photo imports; storage quotas cap what is kept | `countUpload` in `apps/web/src/lib/server/assets.ts` | `apps/web/src/lib/server/assets.test.ts` |
| Agent | Monthly credits, concurrent runs per workspace, tool calls and ops per turn | `workers/agent` | `loop.test.ts`, `session.integration.test.ts`, `agent-runs.test.ts` |
| MCP | Per client and minute, monthly quota | `workers/mcp/src/meter.ts` | `mcp.integration.test.ts`, `index.test.ts` |
| Builds | 2 concurrent per workspace; one publish per project at a time; container CPU, memory and time limits | `apps/web/src/lib/server/temp-link.ts`, `github.ts`, `vercel.ts`, `workers/builder` | `temp-link.test.ts`, T5 |
| Exports (**moved and new**) | 60 images and 30 code exports per workspace and hour, counted at the agent worker endpoints (a room token opens them directly, so a cap only in the web API could be stepped around) | `workers/agent/src/export-limit.ts` | `workers/agent/src/export-limit.test.ts` |
| Temp link passwords | 10 tries per link and visitor per minute (Rate Limiting binding) | `workers/sites` | `site.integration.test.ts` |
| Visitor comments | Per link and hour | `apps/web/src/lib/server/review.ts` | `review.test.ts` |

SECURITY's threat table says "Cloudflare Rate Limiting bindings per user/IP". Except for password tries, the counters are D1 statements instead. They are atomic, per workspace, and work the same locally and in tests. Rate Limiting bindings are per location and approximate, which suits the IP-level password limit better than quotas.

## Verification

- **Turnstile** guards sign-up and magic links (P1; `packages/auth/src/auth.test.ts` "Turnstile", `e2e/auth.spec.ts`).
- **Email verification:**
  - Password sign-ups can't sign in until verified.
  - **Gap fixed:** an OAuth provider can vouch for an address without verifying it. Such a session could run the agent, publish and grant MCP access; only the trial checked. Now:
    - Publishing a temp link, to GitHub or to Vercel, and allowing an MCP client, need `emailVerified` (`requireVerifiedEmail` in `apps/web/src/lib/server/verified.ts`).
    - Room tokens carry `ev`, and the agent refuses turns without it.
  - Evidence: `temp-link.test.ts` ("needs a verified email address"), `session.integration.test.ts` ("needs a verified email address to run turns").

## Audit log

The audit log records:

- **Publishing:** `project.temp_link`, `project.temp_link_remove`, `project.publish_github`, `project.publish_vercel`.
- **Integrations:** `integration.connect`, `integration.disconnect`.
- **MCP:** `mcp.grant`, `mcp.write` and, new, `mcp.revoke`.
- **Billing:** `billing.subscription`, `billing.trial`, `billing.topup`.
- **Projects:** `project.create`, `project.delete`, `project.restore`, `project.duplicate`, `project.export_code`.

Account deletion is P10-5.

**Gap fixed: MCP revoke.** SECURITY promises "revoke in Settings", and the MCP worker's own error page told Free users to "disconnect one", but there was no way to do either. Now:

- Settings → Connections lists the user's MCP clients in the workspace and disconnects one.
- The MCP worker deletes the grant and every token issued under it.
- The app calls the worker with a request signed for that user and workspace only (`mcp-connections` label, 1 minute).

Evidence: `workers/mcp/src/mcp.integration.test.ts` ("lists and revokes connections…": another user can't revoke, forged tokens get 403, and a revoked token gets 401), `apps/web/src/lib/server/mcp-connections.test.ts`, `packages/protocol/src/mcp.test.ts`.

## Blocked (owner)

- **Security contact:** done 2026-12-07. `ZEROCANVAS_SECURITY_CONTACT` is `mailto:security@zerocanvas.app` in the staging and production web configs, and Cloudflare Email Routing forwards that address to the owner. Without the setting, `security.txt` falls back to the `/security` policy page.
- **Production headers:** check them on the deployed app once it exists, for example with `curl -I https://app.zerocanvas.app/sign-in` and an outside header scanner. Cloudflare isn't connected, so they're checked only under `next dev`.
- **Usercontent domain:** uploaded files move to the usercontent domain when it is set up (already noted in P5-4).
