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

const { countUpload, issueUpload, UPLOADS_PER_HOUR } = await import("./assets.ts");

let t: TestDb;
let repos: ReturnType<typeof forWorkspace>;
let ws: Awaited<ReturnType<ReturnType<typeof workspacesRepo>["ensurePersonal"]>>;

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "u1", email: "u1@example.com" });
  ws = await workspacesRepo(t.db).ensurePersonal({ userId: "u1", name: "U1" });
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

describe("a file dropped on the canvas (P4B-3) is checked against the plan before it uploads", () => {
  const MB = 1024 * 1024;
  const server = { authEnv: { BETTER_AUTH_SECRET: "s".repeat(32) } } as unknown as Parameters<
    typeof issueUpload
  >[0];
  const ctx = () =>
    ({ user: { id: "u1" }, workspace: ws, role: "owner", repos }) as unknown as Parameters<
      typeof issueUpload
    >[1];

  it("refuses a file over the plan's size and then a full storage, with the plan error", async () => {
    const project = await repos.projects.create({
      name: "Drops",
      framework: "nextjs",
      templateId: "blank",
      createdBy: "u1",
    });
    const ticket = await issueUpload(server, ctx(), project.id, { name: "photo.png", bytes: MB });
    expect(ticket.maxBytes).toBe(5 * MB);

    await expect(
      issueUpload(server, ctx(), project.id, { name: "huge.png", bytes: 6 * MB }),
    ).rejects.toMatchObject({ code: "LIMIT_REACHED", status: 403 });

    // Fill the Free plan's 250 MB, then a small drop is refused too.
    await repos.assets.createWithinLimits(
      {
        id: "a-full",
        projectId: project.id,
        r2Key: "assets/full.png",
        name: "full.png",
        mime: "image/png",
        bytes: 250 * MB,
        width: 1,
        height: 1,
        sha256: "f".repeat(64),
        createdBy: "u1",
      },
      { maxFiles: 100, maxBytes: 250 * MB },
    );
    const full = issueUpload(server, ctx(), project.id, { name: "dot.png", bytes: 100 });
    await expect(full).rejects.toMatchObject({ code: "LIMIT_REACHED", status: 403 });
    await expect(full).rejects.toThrow(/storage is full/);
  });
});
