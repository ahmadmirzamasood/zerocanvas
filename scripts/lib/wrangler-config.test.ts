/**
 * Wrangler does not inherit bindings into environments, so every env repeats them by hand.
 * These checks catch drift: a binding added to dev but not staging, or staging pointing at a
 * production resource.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const CONFIGS = [
  "apps/web",
  "workers/realtime",
  "workers/agent",
  "workers/mcp",
  "workers/jobs",
  "workers/builder",
  "workers/sites",
];
const ENVS = ["staging", "production"] as const;

type Named = { binding?: string; name?: string };
type EnvConfig = {
  name: string;
  workers_dev?: boolean;
  routes?: { pattern: string; custom_domain?: boolean }[];
  vars?: Record<string, string>;
  d1_databases?: (Named & { database_name: string; database_id?: string })[];
  r2_buckets?: (Named & { bucket_name: string })[];
  kv_namespaces?: (Named & { id?: string })[];
  queues?: { producers?: (Named & { queue: string })[]; consumers?: { queue: string }[] };
  durable_objects?: { bindings: (Named & { class_name: string; script_name?: string })[] };
  services?: (Named & { service: string })[];
};
type Config = EnvConfig & { env: Record<string, EnvConfig> };

/** Our wrangler.jsonc files only use full-line `//` comments (the header). */
function readConfig(dir: string): Config {
  const text = readFileSync(join(root, dir, "wrangler.jsonc"), "utf8");
  return JSON.parse(
    text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n"),
  ) as Config;
}

function bindingNames(c: EnvConfig): Record<string, string[]> {
  const names = (xs: Named[] | undefined) => (xs ?? []).map((x) => x.binding ?? x.name ?? "?");
  return {
    d1: names(c.d1_databases),
    r2: names(c.r2_buckets),
    kv: names(c.kv_namespaces),
    queueProducers: names(c.queues?.producers),
    queueConsumers: (c.queues?.consumers ?? []).map((q) =>
      q.queue.replace(/-(dev|staging|production)-/, "-<env>-"),
    ),
    durableObjects: names(c.durable_objects?.bindings),
    services: names(c.services),
  };
}

/** Every resource and worker reference an env uses, so we can check it targets that env. */
function resourceNames(c: EnvConfig): string[] {
  return [
    c.name,
    ...(c.d1_databases ?? []).map((d) => d.database_name),
    ...(c.r2_buckets ?? []).map((b) => b.bucket_name),
    ...(c.queues?.producers ?? []).map((q) => q.queue),
    ...(c.queues?.consumers ?? []).map((q) => q.queue),
    ...(c.durable_objects?.bindings ?? []).flatMap((d) => (d.script_name ? [d.script_name] : [])),
    ...(c.services ?? []).map((s) => s.service),
  ];
}

describe.each(CONFIGS)("%s/wrangler.jsonc", (dir) => {
  const config = readConfig(dir);

  it("defines staging and production", () => {
    expect(Object.keys(config.env).sort()).toEqual([...ENVS].sort());
  });

  it("points dev (top level) only at dev resources", () => {
    expect(config.vars?.ZEROCANVAS_ENV).toBe("local");
    for (const name of resourceNames(config)) expect(name).toMatch(/-dev($|-)/);
  });

  it.each(ENVS)("repeats every binding in %s", (env) => {
    expect(bindingNames(config.env[env] as EnvConfig)).toEqual(bindingNames(config));
  });

  it.each(ENVS)("points %s only at its own resources", (env) => {
    const c = config.env[env] as EnvConfig;
    expect(c.vars?.ZEROCANVAS_ENV).toBe(env);
    for (const name of resourceNames(c)) expect(name).toMatch(new RegExp(`-${env}($|-)`));
  });

  // routes and workers_dev are inherited by envs, so top-level routes would land in both.
  it("has no routes at the top level", () => {
    expect(config.routes).toBeUndefined();
  });

  // With routes, wrangler quietly turns workers.dev off unless workers_dev is set.
  it.each(ENVS)("sets workers_dev explicitly when %s has routes", (env) => {
    const c = config.env[env] as EnvConfig;
    if (c.routes) expect(typeof c.workers_dev).toBe("boolean");
  });

  it.each(ENVS)("claims only %s hostnames", (env) => {
    for (const { pattern } of config.env[env]?.routes ?? []) {
      if (env === "staging" && pattern === SHARED_SITES_ROUTE) continue;
      if (env === "staging") expect(pattern).toMatch(/(^|[.-])staging[.-]/);
      else expect(pattern).not.toMatch(/staging/);
    }
  });
});

/**
 * Cloudflare's free certificate covers one level of wildcard, so until production launches,
 * staging's temporary links use `*.zerocanvas.site` (owner decision, 2026-12-08). Only the
 * sites worker may claim it, and never staging and production at once.
 */
const SHARED_SITES_ROUTE = "*.zerocanvas.site/*";

describe("the shared temporary-link wildcard", () => {
  const claims = CONFIGS.flatMap((dir) =>
    ENVS.flatMap((env) =>
      (readConfig(dir).env[env]?.routes ?? [])
        .filter((r) => r.pattern === SHARED_SITES_ROUTE)
        .map(() => `${dir}:${env}`),
    ),
  );

  it("is claimed by one sites worker env at most", () => {
    expect(claims.length).toBeLessThanOrEqual(1);
    for (const claim of claims) expect(claim).toMatch(/^workers\/sites:/);
  });

  it("matches the sites domain that env serves links on", () => {
    const sites = readConfig("workers/sites");
    for (const claim of claims) {
      const env = claim.split(":")[1] as (typeof ENVS)[number];
      expect(sites.env[env]?.vars?.ZEROCANVAS_SITES_DOMAIN).toBe("zerocanvas.site");
    }
  });
});
