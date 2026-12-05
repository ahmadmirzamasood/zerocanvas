import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_LIMITS, exportAllowed } from "./export-limit.ts";

let t: TestDb;
let usage: ReturnType<typeof forWorkspace>["usage"];

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "u1", email: "u1@example.com" });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "u1", name: "U1" });
  usage = forWorkspace(t.db, ws.id).usage;
}, 60_000);

afterAll(async () => {
  await t?.dispose();
});

describe("export rate limits (SECURITY: rate limits on exports)", () => {
  it("caps code exports per workspace and hour, atomically, and resets next hour", async () => {
    const max = EXPORT_LIMITS.code_exports.perHour;
    const now = new Date("2026-12-05T10:15:00Z");
    const results = await Promise.all(
      Array.from({ length: max + 5 }, () => exportAllowed(usage, "code_exports", now)),
    );
    expect(results.filter(Boolean)).toHaveLength(max);
    // Image exports count separately.
    expect(await exportAllowed(usage, "image_exports", now)).toBe(true);
    expect(await exportAllowed(usage, "code_exports", new Date("2026-12-05T11:00:00Z"))).toBe(true);
  });
});
