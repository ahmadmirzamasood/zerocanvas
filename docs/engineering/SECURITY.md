# ZeroCanvas Security (v2: hosted)

> Agent-facing. ZeroCanvas is a multi-tenant SaaS. It stores customers' designs and code, runs builds of user-written code, holds GitHub and Vercel tokens, and lets LLM agents and external MCP clients act on projects. This file defines the threat model, the required controls, and the test checklist that gates phases in `docs/project/PLAN.md`.

## 1. Assets
1. Customer projects (design docs, code, assets): integrity and confidentiality across tenants.
2. Third-party tokens: GitHub App installations, Vercel tokens, MCP OAuth grants, BYO Anthropic keys.
3. Accounts and sessions.
4. Our infrastructure and bill (abuse of builds, agents, storage, Browser Rendering).
5. Customer sites' visitors (temp links must not become phishing or malware hosts).

## 2. Threats and controls

| Area | Threat | Control |
|---|---|---|
| Tenant isolation | User A reads or edits user B's project | Every D1 query goes through a repository layer that requires `workspaceId`; every request is authorized by `(user, workspace, project, role)`; ProjectRoom accepts only a signed, 5-minute room token naming the project; R2 keys are prefixed `ws/<workspaceId>/` and are only reachable through signed URLs or authorized handlers; IDs are random (UUIDv7/ULID), never sequential |
| Auth | Account takeover, session theft | Better Auth with HttpOnly, Secure, SameSite=Lax cookies; email verification before linking accounts by email; rate-limited sign-in and magic links; password hashing with scrypt/argon2 (library default); optional TOTP 2FA (Later); session revocation on password change |
| CSRF / XSS in app | Forged requests, script injection via project names, comments or rich text | Next.js server actions/route handlers check Origin; strict CSP on `app.zerocanvas.com` (no inline scripts except nonce'd, no `unsafe-eval`); React escaping; comments rendered as plain text + mentions; no user HTML on the app origin |
| Third-party markup | Embeds and head/body snippets running with the app's privileges | **Embed code never runs on the app origin.** Embeds and Preview render in sandboxed iframes on `usercontent.zerocanvas.site` (separate registrable domain) with `sandbox="allow-scripts"` (no same-origin with the app), postMessage only with origin checks and schema validation |
| Build sandbox | Malicious `package.json` scripts, crypto mining, exfiltration, lateral movement | Builds run in Cloudflare Containers with no secrets, no platform bindings, CPU/memory/time limits (2 vCPU, 8 GB, 5 min), egress allowlist (npm registry, and Google Fonts for `next/font` and Astro fonts; GET and HEAD only), fresh container per build, output size limit; dependency installs use `--ignore-scripts` for packages not in our template allowlist (Pro users can enable scripts per project, with a warning) |
| Temp links hosting | Phishing, malware, SEO spam on `*.zerocanvas.site` | Separate domain from app; `noindex`; Free links expire in 7 days and carry a badge; abuse report link; automated scan of builds for known phishing kit patterns and external form posts to credential-collecting endpoints; ability to take a link down instantly (KV flag) |
| Uploads | Malicious SVGs, polyglots, oversized files | MIME sniffing (magic bytes) must match the extension; allowlist PNG/JPEG/WebP/AVIF/GIF/SVG; SVG sanitized (strip scripts, event handlers, foreign objects, external refs) and served from the usercontent domain with `Content-Type` set and `Content-Security-Policy: sandbox`; size limits per plan; sha256 dedupe |
| Third-party tokens | Token theft from DB or logs | Encrypt at rest with AES-256-GCM using a key in Workers secrets (envelope: per-row data key wrapped by the master key, key version stored for rotation); never log; never send to the model, the browser or containers; GitHub App installation tokens fetched just-in-time (1-hour expiry); minimal scopes |
| Publish | Pushing to the wrong repo, overwriting user work | Only from a user click (never agents/MCP); repo + branch confirmed in the dialog; commits only (no force push, no history rewrite); if the branch has commits not made by ZeroCanvas since our last push, stop and ask |
| Agent | Prompt injection via page text, comments, skills, uploaded file names, code | Tools operate only inside the current project; no network, no shell, no publish, no billing, no cross-project access; tool outputs labeled as untrusted data; per-turn op budget (nodes, files, bytes) with pause for confirmation; user skills sanitized and shown to the user before activation; secrets redacted from code sent to the model |
| MCP | Stolen OAuth tokens, over-broad access | OAuth 2.1 with PKCE; consent lists workspace + projects + scopes (`read`, `write`); tokens short-lived with refresh rotation; revoke in Settings; per-client rate limits and monthly quotas (`docs/product/BILLING.md`); audit log of every write call |
| Billing | Webhook spoofing, plan bypass | Verify provider signature; idempotent by event id; plan limits enforced server-side in the ops validator, job enqueuers and agent/MCP meters, never only in the UI |
| Abuse / cost | Free-tier farming, build or agent abuse, DoS | Cloudflare Rate Limiting bindings per user/IP; Turnstile on signup; email verification before agent and publish; per-plan concurrency limits; Browser Rendering and build quotas; anomaly alerts on spend |
| Supply chain | Malicious or vulnerable dependencies | Lockfiles; `pnpm audit` and `cargo audit` in CI; Renovate with review; license allowlist (see `AGENTS.md`); pinned template dependencies for generated projects |
| Privacy | Leaking customer data | Data stays in Cloudflare (R2/D1/DO); model provider receives only what the user's agent run needs; no training on customer data; telemetry without content; data export and account deletion (hard delete within 30 days) |

## 3. Required controls checklist
- [x] Repository layer enforces `workspaceId` on every query (lint rule forbids importing Drizzle tables outside `packages/db/repos`). (P1-1: `forWorkspace()` repos, Biome `noRestrictedImports`; T1 API e2e in P1-7.)
- [x] Room tokens: HMAC-signed, 5-minute expiry, bound to user + project + role. (P2-5: `packages/protocol/src/room.ts`, verified in `workers/realtime` before the Durable Object; T2 in `workers/realtime/src/room.integration.test.ts`.)
- [x] CSP and security headers on app, usercontent and sites origins (separate policies). (P10-4: app pages get a per-request nonce CSP from `apps/web/src/proxy.ts` and `apps/web/src/lib/csp.ts`, and every response gets `nosniff`, `X-Frame-Options: DENY`, Referrer-Policy, Permissions-Policy, COOP and, outside dev, HSTS; usercontent shells and sites unchanged. `csp.test.ts`, `e2e/security-headers.spec.ts`; details in `docs/engineering/security-review.md`.)
- [x] Sandboxed iframes for all user code; postMessage origin + schema checks both ways. (P5-7, P6-5; T3. Reviewed in P10-4: the editor's `"*"` target to its own opaque-origin Preview frame is accepted, see `security-review.md`.)
- [x] Build container: no secrets, egress allowlist, limits, one build per container. (P9-1: `workers/builder`; T5 in `workers/builder/test/sandbox.container.test.ts`, run in CI)
- [x] Upload pipeline: sniffing, SVG sanitizer, size limits, sandbox CSP on serve. (P5-4: `packages/integrations/src/assets`, `apps/web/src/lib/server/assets.ts`; T4 green. Files are served from the app origin with `sandbox` CSP and `nosniff` until the usercontent domain exists; moving them there is part of the domain setup.)
- [x] Token encryption with key rotation support; no tokens in logs (log redaction middleware). (P9-6: `packages/integrations/src/secrets`, `packages/protocol/src/redact.ts`; T7 green)
- [x] Agent and MCP tool allowlist; no publish/billing/delete-project tools; per-turn budgets. (P7; `packages/agent-tools/src/index.test.ts`, the MCP `tools/list` check in `workers/mcp/src/mcp.integration.test.ts`, `workers/agent/src/loop.test.ts`, T8.)
- [x] Webhook signature verification + idempotency. (P10-1: `verifyWebhook` in `packages/billing/src/polar.ts`, `handleBillingWebhook` in `apps/web/src/lib/server/billing.ts`; T10 in `apps/web/src/lib/server/billing.test.ts` and `e2e/billing.spec.ts`.)
- [x] Rate limits on auth, uploads, agent, MCP, builds, exports. (P10-4 added uploads, 200 files per workspace and hour, and moved the export caps (60 images, 30 code exports per hour) to the agent worker endpoints, which a room token opens directly. Counters are atomic D1 statements; the full map is in `security-review.md`.)
- [x] Turnstile on signup; email verification gating. (P1 Turnstile; P10-4: publishing, MCP consent and agent turns need a verified email, since an OAuth provider can vouch for an unverified one. `requireVerifiedEmail` in `apps/web/src/lib/server/verified.ts`, `ev` in room tokens.)
- [x] Temp link takedown switch and abuse reporting. (P9-2: `docs/runbooks/takedown.md`; T6 green. Builds with a password or card field are refused; scanning for other phishing patterns is still to do.)
- [x] Audit log for publish, integration connect/disconnect, MCP grants, billing changes, deletions. (Reviewed in P10-4; `mcp.revoke` added with Settings → Connections, which revokes an MCP grant and all its tokens. Account deletion is P10-5.)
- [x] Backups: D1 Time Travel enabled; R2 snapshots versioned; restore runbook tested. As built (P10-7): D1 Time Travel is always on (30 days on Workers Paid) and DO SQLite has 30-day point-in-time recovery; R2 has no versioning, so the runbook copies the files bucket weekly to a backup bucket with a 35-day lifecycle (`docs/runbooks/backups-and-monitoring.md`). The local restore drill (`node scripts/backup-drill.ts`) passed on 2026-12-05; the staging Time Travel drill and the R2 copy are **blocked** until the Cloudflare account is connected. Spend anomaly alerts run daily in the jobs worker.

## 4. Test checklist (gates)
| ID | Test | Gate |
|---|---|---|
| T1 | User B cannot read/write user A's project via API, room socket, R2 URL, MCP, or agent tools | P2, P7 |
| T2 | Expired/forged room token rejected | P2 |
| T3 | Embed / snippet script cannot access app cookies, storage or DOM | P5-7 for Preview (`e2e/editor-preview.spec.ts`: script in the preview frame gets an opaque origin, and reading `document.cookie`, `localStorage` or `parent.document` and fetching the app all fail); P6-5 for embeds and snippets (`e2e/editor-embeds.spec.ts`): embed script runs in a sandboxed frame of the usercontent `/embed` shell, on the canvas and nested inside Preview, gets origin `null`, and reading cookies, `localStorage`, `parent.document`, writing to `parent` and fetching the app all fail; page code snippets never execute in the editor (no `<script>` with their text in the app or the Preview frame, no globals set, title unchanged) and appear only in the generated project |
| T4 | SVG with `<script>`, `onload`, `foreignObject`, external `href` is sanitized; polyglot upload rejected | P4 |
| T5 | Build container cannot reach non-allowlisted hosts or read any secret/env; build with infinite loop is killed at the limit | P8 |
| T6 | Temp link serves `noindex`; password protection works; takedown flag returns 451 | P8 |
| T7 | Integration tokens are encrypted in D1 and absent from logs (log scan test) | P8 |
| T8 | Agent with injected instructions in page text/comments/skills does not call disallowed tools or exceed budget | P7 |
| T9 | MCP token for project X cannot touch project Y; quota and rate limit enforced | P7 |
| T10 | Forged billing webhook rejected; duplicate event processed once | P10-1: `apps/web/src/lib/server/billing.test.ts` (forged, re-signed, stale and unsigned deliveries get 403 and change nothing; a duplicate delivery is applied and audited once; an older event can't undo a newer one), `e2e/billing.spec.ts` (forged request over HTTP gets 403) |
| T11 | Plan limits enforced server-side when the UI is bypassed (direct API/WS) | P10-3: `docs/engineering/limit-audit.md` names, for every limit and feature in `plans.ts`, the server code that enforces it and the test that bypasses the UI (direct API, WebSocket, MCP or job); `scripts/lib/limit-audit.test.ts` fails if a key or a named file is missing. The audit found `concurrentAgentRuns` unenforced across projects; now a workspace lease (`packages/db/src/repos/agent-runs.ts`, `workers/agent/src/session.integration.test.ts`) |
| T12 | Account deletion removes D1 rows, R2 objects and DO state | P9 |

## 5. Reporting
`/.well-known/security.txt` (RFC 9116) and the disclosure policy at `/security` are served by the app (P10-4). The contact is `ZEROCANVAS_SECURITY_CONTACT`; until the owner sets it, `security.txt` points to the policy page.
