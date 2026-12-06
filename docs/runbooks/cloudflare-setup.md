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
| `AGENT_SESSION` | Durable Object `AgentSession` | defined in `zerocanvas-agent-<env>` | agent, web, mcp |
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
   pnpm deploy:staging   # realtime → agent → builder → jobs → mcp → sites → web
   ```
5. Smoke test: `curl https://zerocanvas-web-staging.<account-subdomain>.workers.dev/api/health` must return `{"ok":true,...}`.
6. Preview (P5-7) needs both origins, and they must be on different hosts (cookies are scoped by host, not port; production uses a separate registrable domain, `usercontent.zerocanvas.site`). Set `ZEROCANVAS_APP_ORIGIN` (the app's exact origin, https) in the sites worker's env `vars`, and `ZEROCANVAS_USERCONTENT_URL` (the sites worker's exact origin, https) on the web worker. Until both are set, the Preview button is disabled ("Preview isn't configured on this server") and `/preview` answers 503.
   Temporary links (P9-2) are subdomains of the same domain. Set `ZEROCANVAS_SITES_DOMAIN` (e.g. `zerocanvas.site`) in the sites worker's env `vars` and `ZEROCANVAS_SITES_URL` (`https://*.zerocanvas.site`) in the web app's, then add a proxied wildcard DNS record and the route `*.zerocanvas.site/*` to the sites worker. Before launch, ask for the domain to be added to the [Public Suffix List](https://publicsuffix.org/submit/), so that one customer's site can't set cookies for another's.

7. Builds (P9-1) run in Cloudflare Containers, which need the Workers Paid plan and Docker on the machine that deploys (`wrangler deploy` builds and pushes the image; GitHub's Ubuntu runners have Docker). Usage is billed per second while a build runs.

## Custom domains

The app domain is `zerocanvas.app` (bought 2026-12-07). Until its zone is active on the Cloudflare account, staging stays on `workers.dev` and **no wrangler config may contain a `routes` entry for it**: `wrangler deploy` fails for a zone the account doesn't own, and that would break the CI staging deploy.

Owner steps, in order:

1. Cloudflare dashboard → Add a site → `zerocanvas.app` (Free plan is enough). If the registrar has DNSSEC switched on, turn it off first.
2. At the registrar, replace the nameservers (today the registrar's parking servers) with the two Cloudflare shows. Wait until the zone says Active. Re-enable DNSSEC with Cloudflare's DS record if you want it.
3. Tell an agent the zone is active. It then adds `routes` with `"custom_domain": true` per worker and env, and moves the env vars below.

Proposed hostnames. Keep them one label deep: Cloudflare's free Universal certificate covers `*.zerocanvas.app` but not `*.staging.zerocanvas.app`.

| Worker | Staging | Production |
|---|---|---|
| web | `staging.zerocanvas.app` | `app.zerocanvas.app` |
| mcp | `mcp-staging.zerocanvas.app` | `mcp.zerocanvas.app` |
| realtime | `realtime-staging.zerocanvas.app` | `realtime.zerocanvas.app` |
| agent | `agent-staging.zerocanvas.app` | `agent.zerocanvas.app` |

When a worker moves from `workers.dev` to its custom host, update everything that names it: `BETTER_AUTH_URL`, `ZEROCANVAS_REALTIME_URL`, `ZEROCANVAS_AGENT_URL`, `ZEROCANVAS_MCP_URL` (web); `ZEROCANVAS_APP_URL` and `ZEROCANVAS_MCP_URL` (mcp); `ZEROCANVAS_APP_ORIGIN` (sites); the GitHub variable `STAGING_URL`; and the Google and GitHub OAuth redirect URLs (`docs/runbooks/auth-setup.md`).

Mail: add the Resend DNS records for `mail.zerocanvas.app` in the zone. `security@` and `abuse@zerocanvas.app` must exist before launch (Cloudflare Email Routing can forward them to you).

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
