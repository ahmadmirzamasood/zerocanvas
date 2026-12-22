# Billing setup (Polar)

ZeroCanvas sells Pro through **Polar** (merchant of record, `docs/product/BILLING.md` §4). Nothing here is set up yet: until it is, Settings → Billing says "Payments aren't set up on this server yet", the trial still works, and no workspace can buy Pro. Locally, `ZEROCANVAS_BILLING_MOCK=1` replaces Polar with local pages (below).

How it works (P10-1): the app opens Polar's hosted checkout and customer portal. **Only the webhook changes a plan.** Coming back from checkout changes nothing; the page waits for the webhook. Webhooks are verified (Standard Webhooks signature, 5-minute window), and each delivery is handled once (`webhook_events`). Subscriptions keep the newest provider state, so a late or repeated event can't undo a newer one. Pro is stored on the workspace with an end date (period end + 3 days, or + 7 days while a renewal payment is failing), so a lost cancellation still lapses on its own.

## Owner steps

Do staging first, against **Polar's sandbox** (`sandbox.polar.sh`, test card 4242 4242 4242 4242). Production uses `polar.sh`; the app refuses a sandbox setup when `ZEROCANVAS_ENV=production`.

1. **Organization.** Create the Polar organization (sandbox, then production). Production needs Polar's account review and payout details.
2. **Products.** Create two recurring products (Polar makes one product per billing interval):
   - "ZeroCanvas Pro (monthly)": fixed price $24, interval month.
   - "ZeroCanvas Pro (yearly)": fixed price $228, interval year.
   - Leave **trials off**: ZeroCanvas runs its own 14-day trial without a card. Polar's API version 2026-10 asks for a card on trials.
   - Copy each product id.
3. **Access token.** Settings → Developers → New token, scopes `checkouts:write`, `customer_sessions:write` (and read scopes for subscriptions, orders and customers, for reconciling by hand). Never put it in the browser or in git.
4. **Webhook.** Settings → Webhooks → Add endpoint:
   - URL: `https://<app host>/api/billing/webhooks/polar` (staging: the staging app host).
   - Format: raw. Events: all `subscription.*` events. (`order.*` events are ignored: the top-up packs were removed on 2026-12-07.)
   - Copy the secret (`whsec_…`). The endpoint page says whether it uses Standard Webhooks or Polar's older scheme; ZeroCanvas accepts both.
5. **Secrets** on the web worker (`zerocanvas-web-staging`, then `-production`):
   ```
   wrangler secret put POLAR_ACCESS_TOKEN --env staging
   wrangler secret put POLAR_WEBHOOK_SECRET --env staging
   ```
   and variables `POLAR_SERVER` (`sandbox` on staging, `production` on production), `POLAR_PRODUCT_PRO_MONTHLY` and `POLAR_PRODUCT_PRO_YEARLY` (in `apps/web/wrangler.jsonc` under that env, or as secrets).
6. **Customer portal.** In Polar, allow customers to cancel and to switch between the two products.

## Check it for real (blocked until the steps above are done)

On staging, signed in as a test user whose email is verified:

1. Settings → Billing → Upgrade monthly → pay with the test card. The page says "Confirming your payment…" and then **Current plan: Pro** within a minute. In Polar, Webhooks → Deliveries shows `subscription.created`/`active` answered **202**.
2. Redeliver one of those deliveries from Polar's dashboard: it answers 202 `{"duplicate":true}` and nothing changes.
3. Manage billing → cancel. The page says "Pro is canceled and ends on …". In Polar's sandbox, end the subscription now: the workspace drops to Free, projects beyond 3 show **Read-only**, and none is deleted.
4. Send a request to the webhook URL with a made-up `webhook-signature`: it answers **403**.

## Local mock

`apps/web/.dev.vars`: `ZEROCANVAS_BILLING_MOCK=1` (in `.dev.vars.example`; refused outside local). Checkout opens `/dev/billing/checkout`, whose "Pay with test card" sends a signed `subscription.active` event to the real webhook endpoint with the local secret; the portal (`/dev/billing/portal`) sends `subscription.canceled` or `subscription.revoked`. `e2e/billing.spec.ts` runs the whole flow.

## Operations

- **A customer paid but is still on Free.** Check Polar → Webhooks → Deliveries for failures and redeliver them; the handler is idempotent. Polar disables an endpoint after 10 failed events in a row and emails the organization: re-enable it, then redeliver the skipped events.
- **Refunds and disputes** are handled in Polar; a refund that ends the subscription arrives as `subscription.revoked`.
- **Audit log:** every applied subscription change is recorded as `billing.subscription` (and trials as `billing.trial`) in `audit_log`.
