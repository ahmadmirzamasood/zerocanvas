# Backups, restore, spend alerts and status

Owner runbook (P10-7). The staging Time Travel drill and the staging uptime monitor were done on 2026-12-08 (see "Drill log"). Still to do on the live account: the weekly R2 copy and the provider alerts below.

## What holds data, and how it's backed up

| Store | What's in it | Backup | Window |
| --- | --- | --- | --- |
| D1 (`zerocanvas-<env>`) | Users, workspaces, projects, revisions metadata, billing, audit log | **Time Travel**, always on, no setup | 7 days on Workers Free, 30 days on Workers Paid |
| Durable Objects (ProjectRoom) | The live Loro document of each project | **SQLite point-in-time recovery**, built in | 30 days |
| R2 (`zerocanvas-<env>-files`) | Revision snapshots, assets, build output | **No versioning in R2.** Weekly copy to a backup bucket (below) | As long as the backup bucket keeps it |
| History (in R2 + D1) | Every revision of every project | Restore inside the app (History tab) | The plan's `historyDays` |

Use the Workers Paid plan in production, so D1 keeps 30 days.

## D1: restore with Time Travel

```powershell
pnpm --filter @zerocanvas/web exec wrangler d1 time-travel info zerocanvas-production
```

```powershell
pnpm --filter @zerocanvas/web exec wrangler d1 time-travel info zerocanvas-production --timestamp=2026-12-05T03:00:00Z
```

```powershell
pnpm --filter @zerocanvas/web exec wrangler d1 time-travel restore zerocanvas-production --timestamp=2026-12-05T03:00:00Z
```

- A restore replaces the database in place. It prints a bookmark for the state just before the restore; write it down. To undo the restore, run `restore --bookmark=<that bookmark>`.
- Everything written after the timestamp is lost. If you only need some rows back, restore into a copy instead: `wrangler d1 export zerocanvas-production --remote --output before.sql` first, then restore, export what you need, and restore the bookmark.
- Tell users before restoring production. Stop the jobs worker's cron first so it doesn't run between the restore and the check.

## Durable Objects: restore one project's live document

Point-in-time recovery works per object and isn't available in local dev. Restoring needs a short admin script in `workers/realtime` that calls `ctx.storage.getBookmarkForTime(time)` and then `ctx.storage.onNextSessionRestoreBookmark(bookmark)`, followed by `ctx.abort()` so the object restarts on the restored state. That script hasn't been written. For a single project, restoring a revision from the History tab is the safer route: it's non-destructive and undoable.

## R2: weekly copy

R2 can't version objects. Its bucket locks would block the deletes that history retention and account deletion rely on. Instead, make a second bucket and copy the files bucket into it once a week:

1. Create a bucket named `zerocanvas-production-backup`, with a lifecycle rule that deletes objects after 28 days. Not longer: account deletion promises that data is gone from backups within 30 days (SECURITY "Privacy"). Each weekly copy is a new dated folder, so a file deleted from the files bucket survives only in copies made before, the last of which expires 28 days later. D1 Time Travel and Durable Object recovery keep 30 days, which is the limit.
2. Create an R2 API token that can read the files bucket and write the backup bucket.
3. Copy weekly with any S3-compatible tool. For example, rclone (MIT) with an `r2` remote:
   `rclone copy r2:zerocanvas-production-files r2:zerocanvas-production-backup/$(date +%F) --transfers 16`
4. To restore a file, copy it back to the same key in the files bucket.

## Account deletion: leftovers

Settings → Account deletes an account at once (P10-5): its D1 rows in one batch, then each project's Durable Objects, then a queued job deletes `ws/<workspaceId>/` from R2. The rows go first, so a failure later leaves state nobody can reach rather than projects reset to their template. The web app logs every deletion as `[account-delete]` with counts and, when something failed, the ids:

- `purgeFailed: ["room:<projectId>"]`: that ProjectRoom still holds its storage. Call its `purge()` from a short admin script with the same bindings as the web app, or let it expire with Durable Object recovery's 30 days if the object is never opened again (rooms refuse to open for a project that isn't in D1).
- `filesNotQueued: ["<workspaceId>"]`: the purge job wasn't queued. Send `{"type":"purge","workspaceId":"<id>"}` to the jobs queue.
- `[purge-failed]` from the jobs worker: the queue gave up after its retries. Send the same message again, or delete the prefix with any S3-compatible tool.

The purge job deletes nothing while the workspace still exists in D1, so resending is always safe. Check these logs weekly, so that everything is gone within 30 days.

## Deleted projects: purge

A project deleted from the dashboard can be restored for 30 days. After that, the jobs worker's daily cron (`17 3 * * *`) purges it: the temporary link record, its ProjectRoom, its snapshots and builds in R2, then its D1 rows (P10-8). Images stay, since other projects of the workspace may use the same file. The worker logs `Deleted projects purged` with counts every day.

- `[project-purge-failed]` with a `projectId` and `workspaceId`: that project is claimed (it can no longer be restored) but not finished. Nothing to do at once: the next run starts again from the top, and every step is safe to repeat. If the same id fails for three days in a row, look at the worker's errors for that run (the log has only the error's name); the usual cause is a binding to the realtime or agent worker that isn't deployed.
- More than 500 expired projects in one day: the rest wait for the next run. To catch up sooner, trigger the cron again from the dashboard (Workers → zerocanvas-jobs-<env> → Settings → Triggers).

D1 Time Travel and Durable Object recovery keep a purged project for 30 more days, and the weekly R2 copies for 28.

## Restore drill

Run it locally after each schema migration, and at least once a month:

```powershell
node scripts/backup-drill.ts
```

The drill exports the local D1 database, restores it into an empty database in a temporary folder, and checks that every table has the same row count. `wrangler d1 export` writes each CREATE TABLE next to its rows, so a plain re-import fails with "no such table". The script moves every CREATE TABLE ahead of the rows first. Use the same approach to import any production export by hand.

In staging, run the drill for real. Save the current bookmark (`wrangler d1 time-travel info DB --env staging --json`), create a test project (or a throwaway marker table), restore D1 to the noted time with Time Travel, check that the project is gone, then restore the printed bookmark and check that it's back. Record each run below.

### Drill log

| Date | Where | Result |
| --- | --- | --- |
| 2026-12-05 | Local (Miniflare), `node scripts/backup-drill.ts` | 22 tables, 4,923 rows, every count matched; 1.6 MB export; 55 s |
| 2026-12-08 | Staging D1, Time Travel restore and undo (`wrangler d1 time-travel`) | Saved bookmark B0, created a `drill_marker` table, saved B1. Restore to B0: 6 s, marker gone, users/projects/subscriptions unchanged (4/2/2). Restore to B1: 5 s, marker back, counts unchanged. Dropped the marker; `/api/status` all up |

## Spend alerts

**In the app (built).** Every day at 03:17 UTC, the jobs worker adds up the month's builds and stored bytes across all workspaces. It logs `[spend-alert]` for each threshold passed, and emails the owner at most once a day. Settings are worker vars and secrets on `zerocanvas-jobs-<env>`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `ZEROCANVAS_ALERT_EMAIL` | (none: log only) | Who gets the email. It also needs `RESEND_API_KEY` and `EMAIL_FROM`. |
| `SPEND_ALERT_MONTHLY_USD` | 100 | Estimated month-to-date cost |
| `SPEND_ALERT_DAILY_BUILDS` | 1000 | Builds in the last 24 h, all workspaces |
| `SPEND_ALERT_WORKSPACE_DAILY_BUILDS` | 200 | Builds in the last 24 h by one workspace (abuse) |
| `SPEND_ALERT_STORAGE_GB` | 50 | Stored asset bytes |

The cost estimate uses rough unit costs in `workers/jobs/src/spend.ts` (`DEFAULT_COSTS`). Adjust them once real bills arrive.

**At the providers (blocked; owner sets these up):**

- Cloudflare dashboard → Notifications → "Usage Based Billing": an alert on Workers requests, Durable Objects and R2 storage. This needs a Professional zone plan or higher. Without one, check Billing → Billable usage weekly.
- Polar: payouts and failed-payment emails are on by default. Check them in the Polar dashboard.

## Status page

- `/status` is a public page showing each part as Working, Not responding or Not set up here: Database, Configuration store, File storage, Live editing, Agent, MCP server, and Previews and sites.
- `/api/status` gives the same report as JSON. It answers 200 when nothing is down and 503 otherwise, with no error details.
- Each check times out after 2 seconds. Worker checks call `<worker>/health` using the `ZEROCANVAS_*_URL` vars of the web app.

The page can't report its own outage. Add an outside monitor, such as Better Stack, UptimeRobot, or Cloudflare Health Checks on a Pro zone:

- Check `https://<app>/api/status` every minute and alert on anything other than 200. Staging: an UptimeRobot monitor (free plan, every 5 minutes) watches `https://staging.zerocanvas.app/api/status` since 2026-12-08.
- Check `https://<app>/` as well, so a broken status route doesn't hide an outage.
