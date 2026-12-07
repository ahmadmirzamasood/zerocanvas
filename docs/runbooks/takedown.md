# Take a temporary link down

For phishing, malware or anything else that can't stay online. Visitors get HTTP 451 within about a minute. Publishing again doesn't bring the link back.

1. Copy the name from the address: in `https://cafe-site-552bd9m569.zerocanvas.site` it is `cafe-site-552bd9m569`.
2. Take it down. Put the reason in the value; visitors don't see it.

   ```
   pnpm --filter @zerocanvas/worker-sites exec wrangler kv key put --binding CONFIG --env production --remote "takedown:<name>" "phishing, reported 2026-12-05"
   ```

3. Open the address and check that it says the site was taken down.

To undo it:

```
pnpm --filter @zerocanvas/worker-sites exec wrangler kv key delete --binding CONFIG --env production --remote "takedown:<name>"
```

A user who removes a link and publishes again gets a new address, so for repeated abuse also look at the workspace. Its id is in the `temp_links` table, next to the address.

Reports come to `abuse@zerocanvas.app` from the badge on Free links. That mailbox has to exist before launch.
