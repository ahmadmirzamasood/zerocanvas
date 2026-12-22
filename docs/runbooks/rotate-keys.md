# Rotate the integrations key

Owner: human with access to the Cloudflare account. `INTEGRATIONS_KEY` protects every stored third-party token (Anthropic, GitHub, Vercel). Rotate it once a year, and at once if it may have leaked.

The same value must be set on three workers: `zerocanvas-web-<env>`, `zerocanvas-agent-<env>` and `zerocanvas-jobs-<env>`.

## First time

```sh
openssl rand -base64 48 | tr -d '\n'     # the key
pnpm exec wrangler secret put INTEGRATIONS_KEY --name zerocanvas-web-staging
```

Repeat the second command for the agent and jobs workers, with the same value.

## Rotate

1. Make a new key and put it in front of the old one, with a higher version number. A key without a number is version 1:
   ```
   2:<new key> 1:<old key>
   ```
2. Set that whole line as `INTEGRATIONS_KEY` on all three workers. Set it on the agent and jobs workers first: until they know the new key, they can't open what the web app seals with it.
3. The jobs worker seals every token again with the new key in its daily run, and logs `Integration keys { tokens, resealed, failed }`. Wait for a run where `resealed` and `failed` are both 0.
4. Set `INTEGRATIONS_KEY` to `2:<new key>` on all three workers. The old key is now useless.

`failed` counts tokens that no listed key opens. Those users have to connect the integration again.

If the old key leaked, also ask affected users to reconnect: rotation stops future reads of the database, not the use of tokens already taken.
