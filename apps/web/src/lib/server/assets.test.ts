import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => ({
  ApiFailure: class ApiFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
  notFound: () => new Error("not found"),
}));

const { countUpload, UPLOADS_PER_HOUR } = await import("./assets.ts");

let t: TestDb;
let repos: ReturnType<typeof forWorkspace>;

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "u1", email: "u1@example.com" });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "u1", name: "U1" });
  repos = forWorkspace(t.db, ws.id);
}, 60_000);

afterAll(async () => {
  await t?.dispose();
});

describe("upload rate limit (SECURITY: rate limits on uploads)", () => {
  it("allows a few hundred files an hour per workspace, atomically, then resets", async () => {
    expect(UPLOADS_PER_HOUR).toBe(200);
    const now = new Date("2026-12-05T10:15:00Z");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => countUpload(repos, now, 5)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "RATE_LIMITED", status: 429 });
    await expect(countUpload(repos, new Date("2026-12-05T11:00:00Z"), 5)).resolves.toBeUndefined();
  });
});
