/**
 * Deploys every worker for one environment in dependency order: Durable Object hosts first, so
 * their classes exist before other workers bind to them, then the web app, then the agent
 * (tools) worker. The agent worker goes last because its `v2` migration deletes the old
 * AgentSession class, which Cloudflare refuses while the deployed web or jobs worker still
 * binds it; MCP keeps calling the agent worker already deployed until then.
 * Usage: `node scripts/deploy.ts staging|production` (needs CLOUDFLARE_API_TOKEN + account ID).
 */
import { execFileSync } from "node:child_process";

const env = process.argv[2];
if (env !== "staging" && env !== "production") {
  console.error("Usage: node scripts/deploy.ts staging|production");
  process.exit(1);
}

const ORDER = ["realtime", "builder", "jobs", "mcp", "sites"];
const run = (args: string[]) =>
  execFileSync("pnpm", args, { stdio: "inherit", shell: process.platform === "win32" });

for (const worker of ORDER) {
  console.log(`\n▶ deploying zerocanvas-${worker}-${env}`);
  run(["--filter", `@zerocanvas/worker-${worker}`, "exec", "wrangler", "deploy", "--env", env]);
}
console.log(`\n▶ deploying zerocanvas-web-${env}`);
run(["--filter", "@zerocanvas/web", `deploy:${env}`]);
console.log(`\n▶ deploying zerocanvas-agent-${env}`);
run(["--filter", "@zerocanvas/worker-agent", "exec", "wrangler", "deploy", "--env", env]);
