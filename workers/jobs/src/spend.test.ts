import { usagePeriod } from "@zerocanvas/billing";
import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkSpend,
  DEFAULT_THRESHOLDS,
  estimateUsd,
  type SpendSnapshot,
  watchSpend,
} from "./spend.ts";

const quiet: SpendSnapshot = {
  period: "2026-12",
  mcpCalls: 1000,
  buildsToday: 10,
  buildsThisMonth: 50,
  topBuilder: { workspaceId: "ws", builds: 5 },
  storageBytes: 2 * 1024 ** 3,
};

describe("checkSpend", () => {
  it("is quiet under every threshold", () => {
    expect(estimateUsd(quiet)).toBe(1.03);
    expect(checkSpend(quiet)).toEqual([]);
  });

  it("names each threshold that is passed", () => {
    const loud = {
      ...quiet,
      buildsToday: 1500,
      buildsThisMonth: 6000,
      topBuilder: { workspaceId: "ws-abuse", builds: 400 },
      storageBytes: 60 * 1024 ** 3,
    };
    const alerts = checkSpend(loud);
    expect(alerts.map((a) => a.kind)).toEqual(["monthly", "builds", "workspace-builds", "storage"]);
    expect(alerts[2]?.message).toContain("ws-abuse");
    expect(
      checkSpend(loud, {
        ...DEFAULT_THRESHOLDS,
        monthlyUsd: 1e9,
        dailyBuilds: 1e9,
        workspaceDailyBuilds: 1e9,
        storageGb: 1e9,
      }),
    ).toEqual([]);
  });
});

describe("watchSpend", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
    await insertTestUser(t.d1, { id: "u1", email: "u1@example.com" });
  });
  afterAll(() => t.dispose());

  it("sums usage across workspaces and emails once a day", async () => {
    const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "u1", name: "W" });
    const now = new Date("2026-12-05T03:17:00Z");
    const repos = forWorkspace(t.db, ws.id);
    await repos.usage.increment(usagePeriod(now), "mcp_calls", 1500);
    const { id: projectId } = await repos.projects.create({
      name: "Site",
      framework: "astro",
      templateId: "blank",
      createdBy: "u1",
    });
    await t.d1
      .prepare(
        "insert into builds (id, workspace_id, project_id, revision_id, status, created_at) values ('b1', ?, ?, 'rev', 'ready', ?)",
      )
      .bind(ws.id, projectId, now.getTime() - 60_000)
      .run();
    const kv = new Map<string, string>();
    const store = {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    };
    const send = vi.fn(async () => new Response("{}", { status: 200 }));
    const env = {
      RESEND_API_KEY: "re_test",
      EMAIL_FROM: "a@z.test",
      ZEROCANVAS_ALERT_EMAIL: "o@z.test",
      // One build is enough to pass a threshold this low.
      SPEND_ALERT_MONTHLY_USD: "0.01",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await watchSpend(t.db, store, env, now, send as unknown as typeof fetch);
    expect(first.snapshot).toMatchObject({ period: "2026-12", mcpCalls: 1500 });
    expect(first.alerts.map((a) => a.kind)).toEqual(["monthly"]);
    expect(first.emailed).toBe(true);
    const second = await watchSpend(t.db, store, env, now, send as unknown as typeof fetch);
    expect(second.emailed).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[spend-alert] monthly"));
    warn.mockRestore();
  });
});
