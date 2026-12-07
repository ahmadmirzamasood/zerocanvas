# Cloudflare setup (staging and production)

Owner: human with access to the ZeroCanvas Cloudflare account. Agents cannot do these steps: they need account credentials.

## Environments

| Env | Wrangler | Worker names | `ZEROCANVAS_ENV` | Resources |
|---|---|---|---|---|
| dev | top level of each `wrangler.jsonc` | `zerocanvas-<worker>-dev` | `local` | Simulated by Miniflare; nothing on Cloudflare |
| staging | `--env staging` | `zerocanvas-<worker>-staging` | `staging` | `zerocanvas-staging*` |
| production | `--env production` | `zerocanvas-<worker>-production` | `production` | `zerocanvas-production*` |

Workers: `web` (Next.js via OpenNext, `apps/web`), `realtime`, `agent`, `mcp`, `builder`, `jobs`, `sites` (`workers/*`).

## Bindings

| Binding | Type | Resource (`<env>` = dev, staging, production) | Used by |
|---|---|---|---|
| `DB` | D1 | `zerocanvas-<env>` | web, realtime, agent, mcp, jobs |
| `FILES` | R2 | `zerocanvas-<env>-files` | web, realtime, agent, jobs, sites |
| `NEXT_INC_CACHE_R2_BUCKET` | R2 | `zerocanvas-<env>-next-cache` | web (OpenNext incremental cache) |
| `CONFIG` | KV | auto-provisioned | web, mcp, jobs, sites |
| `JOBS` | Queue producer | `zerocanvas-<env>-jobs` | web, realtime, jobs |
| (consumer) | Queue consumer | `zerocanvas-<env>-jobs`, DLQ `zerocanvas-<env>-jobs-dlq` | jobs |
| `PROJECT_ROOM` | Durable Object `ProjectRoom` | defined in `zerocanvas-realtime-<env>` | realtime, web, agent, mcp |
| `BUILD_SANDBOX` | Durable Object `BuildSandbox` (container) | defined in `zerocanvas-builder-<env>` | jobs |
| `WORKER_SELF_REFERENCE` | Service | `zerocanvas-web-<env>` | web (OpenNext) |
| `IMAGES` | Images | account Images | web (`next/image`) |
| `ASSETS` | Static assets | `.open-next/assets` | web |

`scripts/lib/wrangler-config.test.ts` fails if an env is missing a binding or points at another env's resource.

## One-time setup per environment

Run from a Linux or macOS shell, or from CI. OpenNext's build does not work on Windows without Developer Mode, because it creates symlinks.

1. `pnpm i`, then `pnpm exec wrangler login`, or export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
2. Create the shared resources once. Every worker in an env must point at the same D1 database and KV namespace. Don't rely on per-worker auto-provisioning for these, because each worker could create its own copy.
   ```sh
   ENV=staging   # then repeat with ENV=production
   pnpm exec wrangler d1 create zerocanvas-$ENV
   pnpm exec wrangler kv namespace create zerocanvas-$ENV-config
   pnpm exec wrangler r2 bucket create zerocanvas-$ENV-files
   pnpm exec wrangler r2 bucket create zerocanvas-$ENV-next-cache
   pnpm exec wrangler queues create zerocanvas-$ENV-jobs
   pnpm exec wrangler queues create zerocanvas-$ENV-jobs-dlq
   ```
3. Paste the printed D1 `database_id` into every `d1_databases` entry of that env. Paste the KV `id` into every `kv_namespaces` entry. Then commit the change.
4. Deploy in dependency order, so Durable Object classes exist before anything binds to them:
   ```sh
   pnpm deploy:staging   # realtime → builder → jobs → mcp → sites → web → agent
   ```
5. Smoke test: `curl https://zerocanvas-web-staging.<account-subdomain>.workers.dev/api/health` must return `{"ok":true,...}`.
6. Preview (P5-7) needs both origins, and they must be on different hosts (cookies are scoped by host, not port; production uses a separate registrable domain, `usercontent.zerocanvas.site`). Set `ZEROCANVAS_APP_ORIGIN` (the app's exact origin, https) in the sites worker's env `vars`, and `ZEROCANVAS_USERCONTENT_URL` (the sites worker's exact origin, https) on the web worker. Until both are set, the Preview button is disabled ("Preview isn't configured on this server") and `/preview` answers 503.
   Temporary links (P9-2) are subdomains of the same domain. Set `ZEROCANVAS_SITES_DOMAIN` (e.g. `zerocanvas.site`) in the sites worker's env `vars` and `ZEROCANVAS_SITES_URL` (`https://*.zerocanvas.site`) in the web app's, then add a proxied wildcard DNS record and the route `*.zerocanvas.site/*` to the sites worker. Before launch, ask for the domain to be added to the [Public Suffix List](https://publicsuffix.org/submit/), so that one customer's site can't set cookies for another's.

7. Builds (P9-1) run in Cloudflare Containers, which need the Workers Paid plan and Docker on the machine that deploys (`wrangler deploy` builds and pushes the image; GitHub's Ubuntu runners have Docker). Usage is billed per second while a build runs.

## Custom domains

The app domain is `zerocanvas.app` (bought 2026-12-07 and moved to Cloudflare's nameservers the same day). The wrangler configs give each public worker a [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) (`routes` with `"custom_domain": true`). On deploy, Cloudflare creates the DNS record and the certificate itself, so nothing is added by hand in the DNS tab. A Custom Domain can't be created on a hostname that already has a CNAME record, and the zone must be on the account that deploys.

| Worker | Staging | Production |
|---|---|---|
| web | `staging.zerocanvas.app` | `app.zerocanvas.app` |
| mcp | `mcp-staging.zerocanvas.app` | `mcp.zerocanvas.app` |
| realtime | `realtime-staging.zerocanvas.app` | `realtime.zerocanvas.app` |
| agent | `agent-staging.zerocanvas.app` | `agent.zerocanvas.app` |
| sites (Preview, Embed) | `usercontent-staging.zerocanvas.site` | `usercontent.zerocanvas.site` (not set yet) |
| sites (temporary links) | `*.zerocanvas.site` (route) | not set yet |

**User content (`zerocanvas.site`).** Bought 2026-12-08; it must be a zone on the same Cloudflare account before the change that uses it deploys. Cloudflare's free Universal certificate covers `zerocanvas.site` and one level of wildcard, `*.zerocanvas.site`, and nothing deeper. So staging's temporary links use `*.zerocanvas.site` until production launches (owner decision, 2026-12-08). Then production takes that wildcard, and staging's links move to `*.staging.zerocanvas.site` (needs Advanced Certificate Manager) or are switched off. The wildcard is a plain route, not a Custom Domain, so add its DNS record by hand: in the `zerocanvas.site` zone, **AAAA**, name `*`, `100::`, **Proxied**. `usercontent-staging` is a Custom Domain, which wins over the route. The config test allows `*.zerocanvas.site/*` as staging's one shared route, on the sites worker only and in one env at a time.

Setting `routes` makes wrangler turn the `workers.dev` URL off unless `workers_dev` is set. Staging sets `"workers_dev": true` so its old URLs keep working; production sets `false`. `scripts/lib/wrangler-config.test.ts` checks that every env with routes sets it, that staging routes are staging hosts, and that no routes sit at the top level (envs inherit them).

The env vars that name these hosts are already set in the configs: `BETTER_AUTH_URL`, `ZEROCANVAS_REALTIME_URL`, `ZEROCANVAS_AGENT_URL`, `ZEROCANVAS_MCP_URL` (web); `ZEROCANVAS_APP_URL` and `ZEROCANVAS_MCP_URL` (mcp); `ZEROCANVAS_APP_ORIGIN` (sites). Outside the repo, before the change that moves an env is deployed, add the new app host next to the old one in:

1. The Google OAuth client: redirect URI `https://staging.zerocanvas.app/api/auth/callback/google` (`docs/runbooks/auth-setup.md`).
2. The GitHub OAuth app: callback URL `https://staging.zerocanvas.app/api/auth/callback/github`. A GitHub OAuth app has one callback URL, so this replaces the `workers.dev` one.
3. The Turnstile widget: hostname `staging.zerocanvas.app`.
4. The GitHub App for repo pushes, which is separate from the sign-in OAuth app (`docs/runbooks/github-app-setup.md`):
   - Callback URL: `https://staging.zerocanvas.app/api/integrations/github/callback`
   - Setup URL: `https://staging.zerocanvas.app/api/integrations/github/connect`

   The app builds both from `BETTER_AUTH_URL`, so connecting GitHub fails until they match.
5. The Vercel integration's Redirect URL: `https://staging.zerocanvas.app/api/integrations/vercel/callback` (`docs/runbooks/vercel-setup.md`). It is also built from `BETTER_AUTH_URL`.
6. The Polar webhook URL: `https://staging.zerocanvas.app/api/billing/webhooks/polar` (`docs/runbooks/billing-setup.md`). The old `workers.dev` host still receives it while staging keeps `workers_dev`, but don't rely on that.
7. Leave the GitHub variable `STAGING_URL` unset for now. It would make CI run the local e2e suite against staging after `pnpm deploy:staging`, and that suite isn't staging-safe (see P1-2 in `docs/project/TASKS.md`). When a staging-safe smoke check exists, set it to `https://staging.zerocanvas.app`, the `BETTER_AUTH_URL` host, because sign-in only works there.

Better Auth trusts only `BETTER_AUTH_URL`, so after the move, sign-in through the old `zerocanvas-web-staging.*.workers.dev` URL fails. Its `/api/health` still answers.

Mail: add the Resend DNS records for `mail.zerocanvas.app` in the zone. This was done on 2026-12-07 and the domain is verified. Staging sends from `noreply@mail.zerocanvas.app` (`EMAIL_FROM` in the web and jobs configs). `security@` and `abuse@zerocanvas.app` exist as of 2026-12-07: Cloudflare Email Routing forwards them to the owner's inbox. Each address is its own routing rule under Email → Email Routing → Routing rules (custom address, action *Send to an email*, Active). A verified destination address forwards nothing on its own: without the rule, Cloudflare rejects the address with `550 5.1.1 Address does not exist`. A test from Resend to `security@` was delivered on 2026-12-07 once both rules were added. To enable it, the registrar's default Hostinger MX and SPF records had to be deleted first, because Email Routing refuses to activate alongside another provider's MX records. Resend's records on `mail.` and `send.mail.` are separate and stay. Both the staging and production web configs publish `mailto:security@zerocanvas.app` as `ZEROCANVAS_SECURITY_CONTACT` in `security.txt`. A real mailbox on the apex later (to send as `info@`, for example) would replace Email Routing, and `security@` and `abuse@` would become aliases there.

User content is **not** on this domain. It needs a second registrable domain (`zerocanvas.site` is assumed and not bought yet), see step 6 above.

## CI secrets (GitHub environments)

The GitHub environments `staging` and `production` already exist. `production` requires the owner's review and accepts deployments from `main` only. The `deploy-staging` CI job is skipped until the repository variable `CLOUDFLARE_DEPLOY_ENABLED` is `true`. Set it after adding the secrets below:

```sh
gh variable set CLOUDFLARE_DEPLOY_ENABLED --body true
```

Add these to each environment:

- `CLOUDFLARE_API_TOKEN`: an API token with Workers Scripts, D1, R2, KV, Queues, Containers: Edit and Account Settings: Read, limited to the ZeroCanvas account.
- `CLOUDFLARE_ACCOUNT_ID`.
- Variable `STAGING_URL` (staging environment only): the deployed web URL, used by the post-deploy smoke e2e.

## Local development

`pnpm dev` runs `next dev` for `apps/web` and `wrangler dev` for each worker. Ports: web 3000, realtime 8787, agent 8788, mcp 8789, jobs 8790, sites 8791. Miniflare simulates D1, R2, KV, Queues and Durable Objects. The dev registry connects the web app's Durable Object bindings to the realtime and agent workers while they run. Local state lives in each package's `.wrangler/` folder. Copy `apps/web/.dev.vars.example` to `apps/web/.dev.vars`.
