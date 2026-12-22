import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// `pnpm dev` serves the web app on 3000 (see docs/runbooks/cloudflare-setup.md).
const baseURL = process.env.ZEROCANVAS_E2E_BASE_URL ?? "http://localhost:3000";
// The realtime worker (8787). Override when that port is taken locally; the web app's
// ZEROCANVAS_REALTIME_URL must point at the same place.
const realtimeURL = process.env.ZEROCANVAS_E2E_REALTIME_URL ?? "http://127.0.0.1:8787";
// The sites worker (8791): the usercontent origin Preview frames. The web app's
// ZEROCANVAS_USERCONTENT_URL must point at the same place.
const usercontentURL = process.env.ZEROCANVAS_E2E_USERCONTENT_URL ?? "http://127.0.0.1:8791";
// The agent worker (8788, P7-4). The web app's ZEROCANVAS_AGENT_URL must point at the same place.
const agentURL = process.env.ZEROCANVAS_E2E_AGENT_URL ?? "http://127.0.0.1:8788";
// The MCP worker (8789, P7-6). The web app's ZEROCANVAS_MCP_URL must point at the same place.
const mcpURL = process.env.ZEROCANVAS_E2E_MCP_URL ?? "http://127.0.0.1:8789";
// The jobs worker (8790, P9-2) builds temporary links, with a stand-in for the build sandbox.
const jobsURL = process.env.ZEROCANVAS_E2E_JOBS_URL ?? "http://127.0.0.1:8790";
// Realtime, agent and MCP share a dev registry: the agent calls ProjectRoom over a DO binding.
const roomsRegistry = join(tmpdir(), "zerocanvas-e2e-wrangler-registry");

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  // next dev compiles each route on first request; allow for that on cold runs.
  expect: { timeout: 20_000 },
  timeout: 90_000,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "on-first-retry" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // Against a deployed URL (staging smoke) no local server is started.
  webServer: process.env.ZEROCANVAS_E2E_BASE_URL
    ? undefined
    : [
        {
          // The web app. Its other Durable Object and queue bindings are declared but not
          // needed (the health check runs without those workers), and with every worker's
          // `wrangler dev` running, next dev on Windows keeps full-reloading pages
          // (see docs/project/MEMORY.md).
          command: "pnpm --filter @zerocanvas/web dev",
          url: `${baseURL}/api/health`,
          reuseExistingServer: !process.env.CI,
          // Show dev server logs so a worker that fails to start is diagnosable in CI.
          stdout: "pipe",
          timeout: 180_000,
        },
        {
          // The realtime worker (ProjectRoom) for editor sync tests. It gets its own dev registry:
          // the web app never calls the DO itself (browsers connect to the worker), and on
          // Windows a shared registry made next dev full-reload much more often.
          command: "pnpm --filter @zerocanvas/worker-realtime dev",
          env: { WRANGLER_REGISTRY_PATH: roomsRegistry },
          url: `${realtimeURL}/health`,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          timeout: 180_000,
        },
        {
          // The agent (tools) worker: AgentTools for MCP, screenshots, image and code exports.
          command: "pnpm --filter @zerocanvas/worker-agent dev",
          env: { WRANGLER_REGISTRY_PATH: roomsRegistry },
          url: `${agentURL}/health`,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          timeout: 180_000,
        },
        {
          // The MCP worker (OAuth + MCP); it calls the agent's AgentTools over a service binding.
          command: "pnpm --filter @zerocanvas/worker-mcp dev",
          env: { WRANGLER_REGISTRY_PATH: roomsRegistry },
          url: `${mcpURL}/health`,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          timeout: 180_000,
        },
        {
          command: "pnpm --filter @zerocanvas/worker-jobs dev",
          env: { WRANGLER_REGISTRY_PATH: join(tmpdir(), "zerocanvas-e2e-wrangler-registry-jobs") },
          url: `${jobsURL}/health`,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          timeout: 180_000,
        },
        {
          // The usercontent origin for Preview (P5-7): a static shell, no bindings needed.
          command: "pnpm --filter @zerocanvas/worker-sites dev",
          env: { WRANGLER_REGISTRY_PATH: join(tmpdir(), "zerocanvas-e2e-wrangler-registry-sites") },
          url: `${usercontentURL}/health`,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          timeout: 180_000,
        },
      ],
});
