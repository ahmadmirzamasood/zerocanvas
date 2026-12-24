import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_WS_PROTOCOL,
  desktopUsageResponseSchema,
  desktopWsServerMessageSchema,
  type ProviderUsageSnapshot,
} from "@zerocanvas/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createDesktopServer } from "../server.ts";
import { ClaudeUsageFetcher } from "./claude-fetcher.ts";
import { CodexUsageFetcher } from "./codex-fetcher.ts";
import { buildIsolatedEnv } from "./credentials.ts";
import { ProviderUsageRegistry } from "./registry.ts";
import {
  aggregateTokenAnalytics,
  estimateTurnCostUsd,
  parseTranscriptLine,
  scanTranscriptDirectory,
  TokenAnalyticsTracker,
} from "./transcript-analytics.ts";
import type { ProviderUsageFetchContext, ProviderUsageFetcher } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCli(dir: string, name: string, scriptBody: string): string {
  const jsPath = join(dir, `${name}.cjs`);
  writeFileSync(jsPath, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-account credential isolation and cacheKey invalidation (P11-6)", () => {
  it("strips ambient provider credentials when isolateCredentials is true", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-ambient-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-ambient-secret",
      CLAUDE_CONFIG_DIR: "/ambient/claude",
      OPENAI_API_KEY: "sk-openai-ambient-secret",
      CODEX_HOME: "/ambient/codex",
    };

    const isolated = buildIsolatedEnv(baseEnv, { CLAUDE_CONFIG_DIR: "/work/claude" }, true);
    expect(isolated.PATH).toBe("/usr/bin");
    expect(isolated.ANTHROPIC_API_KEY).toBeUndefined();
    expect(isolated.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(isolated.OPENAI_API_KEY).toBeUndefined();
    expect(isolated.CODEX_HOME).toBeUndefined();
    expect(isolated.CLAUDE_CONFIG_DIR).toBe("/work/claude");

    const ambient = buildIsolatedEnv(baseEnv, undefined, false);
    expect(ambient.ANTHROPIC_API_KEY).toBe("sk-ant-ambient-secret");
    expect(ambient.CODEX_HOME).toBe("/ambient/codex");
  });

  it("isolates multiple Claude & Codex accounts and immediately invalidates cache on account switch", async () => {
    const binDir = makeTempDir("zc-usage-bin-");
    const workDir = makeTempDir("zc-claude-work-");
    const personalDir = makeTempDir("zc-claude-personal-");
    const codexDir = makeTempDir("zc-codex-home-");
    const callCounterFile = join(binDir, "calls.log");

    writeFileSync(
      join(workDir, ".credentials.json"),
      JSON.stringify({ account: "work-v1", token: "sk-ant-work-secret-1111" }),
      "utf8",
    );
    writeFileSync(
      join(personalDir, ".credentials.json"),
      JSON.stringify({ account: "personal-v1", token: "sk-ant-personal-secret-2222" }),
      "utf8",
    );
    writeFileSync(
      join(codexDir, "auth.json"),
      JSON.stringify({ account: "codex-work", token: "sk-codex-secret-3333" }),
      "utf8",
    );

    const claudeBin = makeFakeCli(
      binDir,
      "claude",
      `
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(${JSON.stringify(callCounterFile)}, "claude\\n");
if (process.env.ANTHROPIC_API_KEY === "sk-ant-ambient-leak") {
  console.log(JSON.stringify({ status: "error", detail: "Ambient key leaked!" }));
  process.exit(0);
}
const cfgDir = process.env.CLAUDE_CONFIG_DIR || "";
const raw = fs.readFileSync(path.join(cfgDir, ".credentials.json"), "utf8");
const creds = JSON.parse(raw);
const pct = creds.account === "work-v1" ? 22 : creds.account === "work-v2" ? 88 : 54;
console.log(JSON.stringify({
  five_hour: { utilization: pct, resets_at: "2026-12-12T18:00:00.000Z" },
  extra_usage: { remaining: 12.5 }
}));
`,
    );

    const codexBin = makeFakeCli(
      binDir,
      "codex",
      `
const fs = require("node:fs");
const path = require("node:path");
if (process.env.OPENAI_API_KEY === "sk-openai-ambient-leak") {
  console.log(JSON.stringify({ status: "error", detail: "Ambient OpenAI key leaked!" }));
  process.exit(0);
}
const raw = fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8");
const creds = JSON.parse(raw);
console.log(JSON.stringify({
  rate_limits: {
    primary: { used_percent: creds.account === "codex-work" ? 41 : 95, reset_at: "2026-12-12T20:00:00.000Z" }
  },
  credits: { balance: 30 }
}));
`,
    );

    let nowMs = Date.parse("2026-12-12T12:00:00.000Z");
    const claudeFetcher = new ClaudeUsageFetcher();
    const codexFetcher = new CodexUsageFetcher();

    const registry = new ProviderUsageRegistry({
      fetchers: [claudeFetcher, codexFetcher],
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: "sk-ant-ambient-leak",
        OPENAI_API_KEY: "sk-openai-ambient-leak",
      },
      ttlMs: 60_000,
      now: () => nowMs,
      accounts: [
        { provider: "claudeAgent", instanceId: "work", configDir: workDir, binaryPath: claudeBin },
        {
          provider: "claudeAgent",
          instanceId: "personal",
          configDir: personalDir,
          binaryPath: claudeBin,
        },
        { provider: "codex", instanceId: "codex-work", configDir: codexDir, binaryPath: codexBin },
      ],
    });

    // Verify cacheKey never contains raw secrets.
    const workKey1 = claudeFetcher.cacheKey({
      provider: "claudeAgent",
      instanceId: "work",
      configDir: workDir,
      env: {},
      isolateCredentials: true,
    });
    expect(workKey1).toMatch(/^sha256:[0-9a-f]{24}$/);
    expect(workKey1).not.toContain("sk-ant-work-secret-1111");

    // 1. First fetch populates cache for all 3 isolated accounts without ambient leakage.
    const first = await registry.fetchAll();
    expect(first).toHaveLength(3);
    const workSnap = first.find((s) => s.instanceId === "work");
    const personalSnap = first.find((s) => s.instanceId === "personal");
    const codexSnap = first.find((s) => s.instanceId === "codex-work");
    expect(workSnap?.status).toBe("ok");
    expect(workSnap?.windows[0]?.usedPercent).toBe(22);
    expect(workSnap?.extraCreditsRemaining).toBe(12.5);
    expect(personalSnap?.status).toBe("ok");
    expect(personalSnap?.windows[0]?.usedPercent).toBe(54);
    expect(codexSnap?.status).toBe("ok");
    expect(codexSnap?.windows[0]?.usedPercent).toBe(41);
    expect(codexSnap?.extraCreditsRemaining).toBe(30);

    // 2. Second fetch within TTL serves from cache (no extra CLI invocations).
    nowMs += 5_000;
    const cachedCallsBefore = countLines(callCounterFile);
    const second = await registry.fetchAll();
    expect(countLines(callCounterFile)).toBe(cachedCallsBefore);
    expect(second.find((s) => s.instanceId === "work")?.windows[0]?.usedPercent).toBe(22);

    // 3. Account switch on `work` mutates `.credentials.json` -> cacheKey changes -> immediate invalidation before TTL!
    writeFileSync(
      join(workDir, ".credentials.json"),
      JSON.stringify({ account: "work-v2", token: "sk-ant-work-secret-9999" }),
      "utf8",
    );
    nowMs += 1_000; // Still well within 60s TTL.
    const third = await registry.fetchAll();
    expect(countLines(callCounterFile)).toBe(cachedCallsBefore + 1); // Only `work` re-fetched; `personal` stayed cached!
    expect(third.find((s) => s.instanceId === "work")?.windows[0]?.usedPercent).toBe(88);
    expect(third.find((s) => s.instanceId === "personal")?.windows[0]?.usedPercent).toBe(54);
  });

  it("reports usage as unavailable, not an error, when Claude Code has no usage command", async () => {
    const binaryPath = makeFakeCli(
      makeTempDir("zc-usage-old-"),
      "claude",
      `console.error("error: unknown option '--json'"); process.exit(1);`,
    );
    const snapshot = await new ClaudeUsageFetcher().fetch({
      provider: "claudeAgent",
      isolateCredentials: false,
      env: process.env,
      binaryPath,
      timeoutMs: 20_000,
    });
    expect(snapshot.status).toBe("unavailable");
  }, 25_000);

  it("never throws when a fetcher fails or rejects and redacts secrets from error details", async () => {
    const throwingFetcher: ProviderUsageFetcher = {
      provider: "claudeAgent",
      cacheKey: () => "sha256:fixed",
      fetch: async (_ctx: ProviderUsageFetchContext): Promise<ProviderUsageSnapshot> => {
        throw new Error("Auth failed for Bearer sk-ant-secret-token-1234567890");
      },
    };

    const registry = new ProviderUsageRegistry({
      fetchers: [throwingFetcher],
      accounts: [{ provider: "claudeAgent", instanceId: "broken" }],
    });

    const snapshots = await registry.fetchAll();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.status).toBe("error");
    expect(snapshots[0]?.detail).toContain("[redacted]");
    expect(snapshots[0]?.detail).not.toContain("sk-ant-secret-token-1234567890");
  });
});

describe("local transcript token & cost analytics (P11-6)", () => {
  it("parses Claude Code and Codex JSONL transcripts and estimates USD cost", async () => {
    const claudeDir = makeTempDir("zc-claude-transcripts-");
    const codexDir = makeTempDir("zc-codex-transcripts-");
    mkdirSync(join(claudeDir, "proj-a"), { recursive: true });

    const claudeLines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-12T10:00:00.000Z",
        message: {
          model: "claude-sonnet-5",
          usage: {
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 20_000,
          },
        },
      }),
      JSON.stringify({
        type: "result",
        timestamp: "2026-12-12T10:05:00.000Z",
        model: "claude-sonnet-5",
        usage: { input_tokens: 10_000, output_tokens: 2_000 },
        total_cost_usd: 0.075,
      }),
      "not-json-line",
    ].join("\n");
    writeFileSync(join(claudeDir, "proj-a", "session-1.jsonl"), claudeLines, "utf8");

    const codexLines = [
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-12T11:00:00.000Z",
        payload: {
          type: "token_count",
          model: "gpt-5.3-codex",
          info: {
            last_token_usage: {
              input_tokens: 200_000,
              cached_input_tokens: 100_000,
              output_tokens: 25_000,
            },
          },
        },
      }),
    ].join("\n");
    writeFileSync(join(codexDir, "rollout-1.jsonl"), codexLines, "utf8");

    const claudeRecords = await scanTranscriptDirectory(claudeDir, "claudeAgent");
    const codexRecords = await scanTranscriptDirectory(codexDir, "codex");
    expect(claudeRecords).toHaveLength(2);
    expect(codexRecords).toHaveLength(1);

    // Explicit cost is preserved; missing cost is estimated from pricing table.
    expect(claudeRecords[1]?.estimatedCostUsd).toBe(0.075);
    expect(
      estimateTurnCostUsd("claude-sonnet-5", {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
      }),
    ).toBe(3);

    const summary = aggregateTokenAnalytics([...claudeRecords, ...codexRecords]);
    expect(summary.totals.turnCount).toBe(3);
    expect(summary.totals.inputTokens).toBe(310_000);
    expect(summary.totals.outputTokens).toBe(37_000);
    expect(summary.totals.cacheReadTokens).toBe(150_000);
    expect(summary.totals.cacheWriteTokens).toBe(20_000);
    expect(summary.totals.totalTokens).toBe(517_000);
    expect(summary.byProvider.map((p) => p.provider)).toEqual(["codex", "claudeAgent"]);
    expect(summary.byModel).toHaveLength(2);

    // Invalid lines return null cleanly.
    expect(parseTranscriptLine("claudeAgent", "{broken")).toBeNull();
  });
});

describe("ZeroCanvas-only usage estimate (P11-23)", () => {
  const entry = (over: {
    id: string;
    model?: string;
    timestamp?: string;
    usage?: Record<string, unknown>;
  }) =>
    JSON.stringify({
      type: "assistant",
      timestamp: over.timestamp ?? new Date().toISOString(),
      requestId: `req-${over.id}`,
      message: {
        id: over.id,
        model: over.model ?? "claude-opus-5-5",
        usage: over.usage ?? { input_tokens: 10, output_tokens: 1_000_000 },
      },
    });

  /** A home folder with one ZeroCanvas session and one from the user's other work. */
  function setup(lines: string[], otherLines: string[] = []) {
    const root = makeTempDir("zc-usage-scope-");
    const workspacesDir = join(root, ".zerocanvas", "desktop", "workspaces");
    const folderFor = (cwd: string) => {
      const dir = join(root, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    writeFileSync(join(folderFor(join(workspacesDir, "p1")), "s.jsonl"), lines.join("\n"));
    writeFileSync(join(folderFor(join(root, "other-app")), "s.jsonl"), otherLines.join("\n"));
    return new TokenAnalyticsTracker({
      workspacesDir,
      sources: [
        { provider: "claudeAgent", dir: join(root, "projects") },
        { provider: "codex", dir: join(root, "codex") },
      ],
    });
  }

  it.each([
    // Official list prices, https://platform.claude.com/docs/en/about-claude/pricing (2026-12-24).
    ["claude-opus-5-6", 4, 20, 0.2, 5],
    ["claude-opus-5-5", 4, 20, 0.2, 5],
    ["claude-opus-5", 5, 25, 0.5, 6.25],
    ["claude-opus-4-1-20250805", 15, 75, 1.5, 18.75],
    ["claude-sonnet-5-5", 2, 10, 0.1, 2.5],
    ["claude-sonnet-5", 2, 10, 0.2, 2.5],
    ["claude-sonnet-4-6", 3, 15, 0.3, 3.75],
    ["claude-fable-5-2", 8, 40, 0.2, 10],
    ["claude-haiku-4-5-20251001", 1, 5, 0.1, 1.25],
  ])("prices %s at its own rates", (model, input, output, cacheRead, cacheWrite) => {
    const M = 1_000_000;
    const cost = (usage: Partial<Parameters<typeof estimateTurnCostUsd>[1]>) =>
      estimateTurnCostUsd(model, { inputTokens: 0, outputTokens: 0, ...usage });
    expect(cost({ inputTokens: M })).toBe(input);
    expect(cost({ outputTokens: M })).toBe(output);
    expect(cost({ cacheReadTokens: M })).toBe(cacheRead);
    expect(cost({ cacheWriteTokens: M })).toBe(cacheWrite);
  });

  it("prices Haiku 5.5 by the length of each prompt", () => {
    const short = { inputTokens: 100_000, outputTokens: 1_000_000 };
    expect(estimateTurnCostUsd("claude-haiku-5-5", short)).toBe(0.51);
    const long = { inputTokens: 100_001, outputTokens: 1_000_000 };
    expect(estimateTurnCostUsd("claude-haiku-5-5", long)).toBeCloseTo(2.55, 4);
  });

  it("charges one-hour cache writes at twice the input price", () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 600_000 },
    };
    const record = parseTranscriptLine("claudeAgent", entry({ id: "m1", usage }));
    expect(record?.estimatedCostUsd).toBeCloseTo(0.4 * 5 + 0.6 * 8, 6);
  });

  it("doubles the price of a fast-mode response", () => {
    const usage = { input_tokens: 0, output_tokens: 1_000_000, speed: "fast" };
    const record = parseTranscriptLine("claudeAgent", entry({ id: "m1", usage }));
    expect(record?.estimatedCostUsd).toBe(40);
  });

  it("counts a message once although Claude Code writes a line for each of its blocks", async () => {
    const tracker = setup([entry({ id: "m1" }), entry({ id: "m1" }), entry({ id: "m2" })]);
    const { totals } = await tracker.getSummary();
    expect(totals.turnCount).toBe(2);
    expect(totals.outputTokens).toBe(2_000_000);
  });

  it("leaves out the user's other Claude Code and Codex work", async () => {
    const tracker = setup([entry({ id: "m1" })], [entry({ id: "other" })]);
    expect((await tracker.getSummary()).totals.turnCount).toBe(1);
  });

  it("covers the last 30 days and says so", async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    const summary = await setup([
      entry({ id: "old", timestamp: old }),
      entry({ id: "new" }),
    ]).getSummary();
    expect(summary.totals.turnCount).toBe(1);
    expect(summary.periodDays).toBe(30);
  });

  it("doesn't count a turn from this run again once its transcript is read", async () => {
    const tracker = setup([entry({ id: "m1" })]);
    tracker.recordTurnUsage({
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      usage: { inputTokens: 10, outputTokens: 1_000_000 },
    });
    expect((await tracker.refresh()).totals.turnCount).toBe(1);
  });

  it("finds ZeroCanvas sessions among Codex transcripts by their folder", async () => {
    const root = makeTempDir("zc-codex-scope-");
    const workspacesDir = join(root, "workspaces");
    const day = join(root, "sessions", "2026", "12", "24");
    mkdirSync(day, { recursive: true });
    const session = (cwd: string) =>
      [
        { type: "session_meta", payload: { cwd } },
        {
          type: "event_msg",
          timestamp: new Date().toISOString(),
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 5, output_tokens: 5 } },
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n");
    writeFileSync(join(day, "a.jsonl"), session(join(workspacesDir, "p1")));
    writeFileSync(join(day, "b.jsonl"), session(join(root, "other-app")));
    const tracker = new TokenAnalyticsTracker({
      workspacesDir,
      sources: [{ provider: "codex", dir: join(root, "sessions") }],
    });
    expect((await tracker.getSummary()).totals.turnCount).toBe(1);
  });

  /** One session file in a ZeroCanvas folder, and a tracker that reads it. */
  function sessionFile(content: string) {
    const root = makeTempDir("zc-usage-scan-");
    const workspacesDir = join(root, "workspaces");
    const dir = join(root, "projects", join(workspacesDir, "p1").replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "s.jsonl");
    writeFileSync(file, content);
    const tracker = new TokenAnalyticsTracker({
      workspacesDir,
      sources: [{ provider: "claudeAgent", dir: join(root, "projects") }],
    });
    return { file, tracker };
  }
  const usageOf = (output_tokens: number) => ({ input_tokens: 0, output_tokens });

  it("lets the runtime do other work while it reads a long history", async () => {
    const filler = `${JSON.stringify({ type: "user", text: "x".repeat(1000) })}\n`.repeat(8000);
    const { tracker } = sessionFile(`${filler}${entry({ id: "m1" })}`);
    let turns = 0;
    let scanning = true;
    const other = () => {
      turns += 1;
      if (scanning) setImmediate(other);
    };
    setImmediate(other);
    const summary = await tracker.refresh();
    scanning = false;
    expect(summary.totals.turnCount).toBe(1);
    expect(turns).toBeGreaterThan(10);
  });

  it("reads a transcript again only when it has changed", async () => {
    const { file, tracker } = sessionFile(entry({ id: "m1", usage: usageOf(111) }));
    const written = new Date(Math.floor(Date.now() / 1000) * 1000);
    utimesSync(file, written, written);
    expect((await tracker.refresh()).totals.outputTokens).toBe(111);

    // Same size and time but other content: only a second read would notice.
    writeFileSync(file, entry({ id: "m1", usage: usageOf(222) }));
    utimesSync(file, written, written);
    expect((await tracker.refresh()).totals.outputTokens).toBe(111);

    appendFileSync(file, `\n${entry({ id: "m2", usage: usageOf(333) })}`);
    expect((await tracker.refresh()).totals.outputTokens).toBe(555);
  });

  it("counts a turn that finishes during a scan once", async () => {
    const { file, tracker } = sessionFile(entry({ id: "m1", usage: usageOf(1) }));
    const first = tracker.refresh();
    appendFileSync(file, `\n${entry({ id: "m2", usage: usageOf(2) })}`);
    tracker.recordTurnUsage({
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      usage: { inputTokens: 0, outputTokens: 2 },
    });
    await first;
    const { totals } = await tracker.getSummary();
    expect(totals.turnCount).toBe(2);
    expect(totals.outputTokens).toBe(3);
  });
});

describe("desktop-server /usage HTTP and WS routes (P11-6)", () => {
  it("serves authenticated GET /usage, POST /usage/refresh, and WS usage.refresh", async () => {
    const token = randomBytes(32).toString("hex");
    const origin = "http://localhost:3000";

    let fetchCount = 0;
    const mockFetcher: ProviderUsageFetcher = {
      provider: "claudeAgent",
      cacheKey: () => "sha256:mockkey",
      fetch: async (ctx) => {
        fetchCount += 1;
        return {
          provider: "claudeAgent",
          ...(ctx.instanceId ? { instanceId: ctx.instanceId } : {}),
          status: "ok",
          fetchedAt: new Date().toISOString(),
          windows: [
            {
              id: "5h",
              label: "5h",
              usedPercent: fetchCount * 10,
              resetAt: "2026-12-12T18:00:00.000Z",
            },
          ],
        };
      },
    };

    const usageRegistry = new ProviderUsageRegistry({
      fetchers: [mockFetcher],
      accounts: [{ provider: "claudeAgent", instanceId: "work" }],
    });
    const tokenAnalytics = new TokenAnalyticsTracker({ disableDefaultSources: true });
    tokenAnalytics.recordTurnUsage({
      provider: "claudeAgent",
      model: "claude-sonnet-5",
      instanceId: "work",
      usage: { inputTokens: 5_000, outputTokens: 1_000 },
    });

    const handle = await createDesktopServer({
      token,
      allowedOrigins: origin,
      usageRegistry,
      tokenAnalytics,
    });

    try {
      // Unauthenticated request is rejected with 401.
      const unauth = await fetch(`${handle.httpUrl}/usage`, { headers: { origin } });
      expect(unauth.status).toBe(401);

      // Authenticated GET /usage returns snapshots + analytics.
      const res = await fetch(`${handle.httpUrl}/usage`, {
        headers: { origin, authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const parsed = desktopUsageResponseSchema.parse(await res.json());
      expect(parsed.snapshots[0]?.windows[0]?.usedPercent).toBe(10);
      expect(parsed.analytics.totals.totalTokens).toBe(6_000);

      // POST /usage/refresh forces a fresh fetch and broadcasts over WS.
      const ws = new WebSocket(handle.wsUrl, [DESKTOP_WS_PROTOCOL, token], {
        headers: { origin },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const wsSnapshotPromise = new Promise<ReturnType<typeof desktopWsServerMessageSchema.parse>>(
        (resolve) => {
          ws.on("message", (raw) => {
            const msg = desktopWsServerMessageSchema.parse(JSON.parse(String(raw)));
            if (msg.type === "usage.snapshot") resolve(msg);
          });
        },
      );

      const refreshRes = await fetch(`${handle.httpUrl}/usage/refresh`, {
        method: "POST",
        headers: {
          origin,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ force: true }),
      });
      expect(refreshRes.status).toBe(200);
      const refreshed = desktopUsageResponseSchema.parse(await refreshRes.json());
      expect(refreshed.snapshots[0]?.windows[0]?.usedPercent).toBe(20);

      const wsMsg = await wsSnapshotPromise;
      expect(wsMsg.type).toBe("usage.snapshot");
      if (wsMsg.type === "usage.snapshot") {
        expect(wsMsg.snapshots[0]?.windows[0]?.usedPercent).toBe(20);
      }
      ws.close();
    } finally {
      await handle.close();
    }
  });
});

function countLines(filePath: string): number {
  try {
    const content = require("node:fs").readFileSync(filePath, "utf8") as string;
    return content.split("\n").filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}
