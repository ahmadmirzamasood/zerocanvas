# Plan limit audit (T11)

P10-3, 2026-12-05. Every limit and feature in `packages/billing/src/plans.ts` is listed here with the server code that enforces it and the test that proves it holds when the UI is bypassed: a direct API call, a WebSocket message, an MCP call or a queued job. The UI may hide things, but it is never the only check (AGENTS.md).

`scripts/lib/limit-audit.test.ts` keeps this table complete. It fails when a plan key is missing from the table, or when a file named here doesn't exist.

## Where the plan comes from

- **Web API:** `planForWorkspace(workspace)` reads the workspace row on every request. A webhook change applies to the next request.
- **Workers** (realtime, MCP, exports): the plan is in the signed room token (`claims.plan`, 5-minute TTL) or in the MCP access check. A connection that is already open keeps its plan until it reconnects. After a downgrade, an open editor keeps editing until it reconnects (at most until the browser reloads or the socket drops); new connections get a viewer token for read-only projects (P10-1).
- **Jobs:** the build and publish jobs check the workspace's plan when they run, not when they were queued.

## Limits

| Key | Enforced on the server | Evidence (UI bypassed) |
| --- | --- | --- |
| `projects` | Inside the insert (`createWithinLimit`, `duplicate`, `restore` in `packages/db/src/repos/projects.ts`). Over-limit projects after a downgrade are read-only: `apps/web/src/lib/server/rooms.ts` issues viewer tokens and `workers/mcp/src/server.ts` refuses writes | `packages/db/src/repos/repos.test.ts` (8 concurrent creates make 3), `packages/db/src/repos/billing.test.ts`, `e2e/billing.spec.ts` (4th create over HTTP is 403; viewer token) |
| `pagesPerProject` | `applyTransaction` limits, applied by ProjectRoom for every client, agent and MCP transaction (`workers/realtime/src/room.ts`, `packages/ops/src/apply.ts`) | `packages/ops/src/apply.test.ts` ("enforces the plan's page limit on growth only") |
| `activeTempLinks` | Inside the save (`packages/db/src/repos/temp-links.ts`), called by `apps/web/src/lib/server/temp-link.ts` | `packages/db/src/repos/temp-links.test.ts` (holds under concurrent requests) |
| `tempLinkMaxDays` | `apps/web/src/lib/server/temp-link.ts` | `apps/web/src/lib/server/temp-link.test.ts` ("keeps to the plan": 8 days on Free is `LIMIT_REACHED`) |
| `vercelProjects` | `apps/web/src/lib/server/vercel.ts` | `apps/web/src/lib/server/vercel.test.ts` ("allows one project on Free, checked on the server") |
| `assetStorageBytes` | Inside the asset insert (`packages/db/src/repos/assets.ts`), from `apps/web/src/lib/server/assets.ts` | `packages/db/src/repos/repos.test.ts` (file count and storage inside the write), `e2e/assets-upload.spec.ts` |
| `assetFiles` | Same statement as storage (`packages/db/src/repos/assets.ts`) | `packages/db/src/repos/repos.test.ts` |
| `assetFileBytes` | Upload URL and upload (`apps/web/src/lib/server/assets.ts`), and photo imports (`apps/web/src/lib/server/pickers.ts`) | `e2e/assets-upload.spec.ts` (5 MB plan limit over HTTP) |
| `mcpCallsPerWeek` | One D1 statement per call, counted in the week that starts Monday 00:00 UTC (`workers/mcp/src/meter.ts`) | `workers/mcp/src/index.test.ts` ("starts a new quota on Monday"), `workers/mcp/src/mcp.integration.test.ts` |
| `mcpCallsPerMinute` | Per client and minute (`workers/mcp/src/meter.ts`) | `workers/mcp/src/index.test.ts`, `workers/mcp/src/mcp.integration.test.ts` |
| `mcpClients` | At consent (`workers/mcp/src/index.ts`) | `workers/mcp/src/mcp.integration.test.ts` ("allows one connected client per workspace on Free") |
| `mcpScreenshotCost` | `workers/mcp/src/meter.ts` | `workers/mcp/src/index.test.ts` (5 on Free, 2 on Pro) |
| `customSkills` | Inside the insert (`apps/web/src/lib/server/user-skills.ts`); MCP lists and loads the workspace's skills only on plans that include them (`workers/mcp/src/server.ts`, `workers/mcp/src/skills.ts`) | `apps/web/src/lib/server/user-skills.test.ts` ("stop at the plan's limit, atomically"), `workers/mcp/src/mcp.integration.test.ts` (hidden and refused after a downgrade) |
| `historyDays` | Listing (`apps/web/src/lib/server/history.ts`) and the daily retention job (`workers/jobs/src/history.ts`) | `workers/jobs/src/history.test.ts` ("keeps 7 days plus the 3 newest named versions per project on Free"), `apps/web/src/lib/server/history.test.ts` |
| `namedVersions` | Inside the update (`apps/web/src/lib/server/history.ts`, `packages/db/src/repos/revisions.ts`) | `packages/db/src/repos/repos.test.ts` ("names within the plan's limit atomically"), `apps/web/src/lib/server/history.test.ts` |
| `imageExportMaxScale` | Web API (`apps/web/src/lib/server/exports.ts`) and again in the renderer (`workers/agent/src/export.ts`) | `workers/agent/src/export.integration.test.ts` ("enforces the plan's largest scale"), `e2e/editor-page-extras.spec.ts` |

## Features

| Key | Enforced on the server | Evidence (UI bypassed) |
| --- | --- | --- |
| `codeCopy` | **Not server-enforceable.** Code View renders the generated source in the browser on every plan (read-only on Free, PRD), so a "copy" button is a convenience, not a protection. The Pro-only ways to take the code away are `codeExport` and `githubPush`, both checked on the server | `packages/billing/src/plans.test.ts` (the flag), `e2e/editor-code-read-only.spec.ts` |
| `codeExport` | Web API (`apps/web/src/lib/server/code-export.ts`) and again from the signed token in the agent worker (`workers/agent/src/export-code.ts`) | `workers/agent/src/export-code.integration.test.ts` ("needs a room token and the Pro plan") |
| `githubPush` | `apps/web/src/lib/server/github.ts`, and Vercel through GitHub in `apps/web/src/lib/server/vercel.ts` | `apps/web/src/lib/server/github.test.ts` ("is part of Pro"), `apps/web/src/lib/server/vercel.test.ts` ("no GitHub") |
| `clientReview` | `apps/web/src/lib/server/temp-link.ts` | `apps/web/src/lib/server/temp-link.test.ts` (review on Free is `PLAN_REQUIRED`), `apps/web/src/lib/server/review.test.ts` (a link without review refuses comments) |
| `tempLinkPassword` | `apps/web/src/lib/server/temp-link.ts` | `apps/web/src/lib/server/temp-link.test.ts` (password on Free is `PLAN_REQUIRED`) |
| `badge` | Written by the server into temp links and deploys (`apps/web/src/lib/server/temp-link.ts`, `workers/jobs/src/publish.ts`) and served by `workers/sites/src/site.ts` | `workers/jobs/src/badge.test.ts`, `workers/sites/src/site.integration.test.ts`, `apps/web/src/lib/server/vercel.test.ts` |

## Findings

1. **Removed (2026-12-07):** the built-in agent and its limits (`agentCreditsPerMonth`, `agentToolCallsPerTurn`, `concurrentAgentRuns`, `byoAnthropicKey`). ZeroCanvas pays for no model tokens; people use their own agent over MCP. Migration `0015_remove_builtin_agent` drops `agent_runs` and `topups` and deletes saved Anthropic keys.
2. **Accepted:** `codeCopy` is a client convenience (see above).
3. **Accepted:** an open editor socket keeps the plan it connected with until it reconnects (room tokens live 5 minutes; reconnects get a fresh token). Downgrades take effect for new connections at once. Payments only ever move a workspace up through a verified webhook, so this can't grant anything that wasn't paid for at connect time.
