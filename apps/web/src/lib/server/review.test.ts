import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import type { EmailMessage } from "@zerocanvas/emails";
import { type ReviewInput, takedownKey, writeSite } from "@zerocanvas/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => ({
  ApiFailure: class extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
}));

const { reviewSite } = await import("./review.ts");

const HOST = "bakery-abcdefghjk";
const kv = new Map<string, string>();
const mail: EmailMessage[] = [];
let t: TestDb;
let repos: ReturnType<typeof forWorkspace>;
let projectId: string;
let deps: Parameters<typeof reviewSite>[0];
const input: ReviewInput = {
  key: "right",
  name: "Jane",
  email: "jane@example.com",
  path: "/about/",
  comment: "Nice",
};

async function publish(change: { reviewKey?: string | null } = {}) {
  const build = await repos.builds.create({ projectId, revisionId: "r", createdBy: "ann" }, 99);
  if ("busy" in build) throw new Error("busy");
  const link = await repos.tempLinks.save(
    {
      projectId,
      host: HOST,
      nextBuildId: build.id,
      passwordHash: null,
      reviewKey: "right",
      badge: false,
      expiresAt: new Date(Date.now() + 3_600_000),
      ...change,
    },
    1,
  );
  if ("limitReached" in link) throw new Error("limit");
  const live = await repos.tempLinks.activate(build.id);
  if (live) await writeSite({ put: async (key, value) => void kv.set(key, value) }, live);
}

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "ann", email: "ann@example.com", name: "Ann" });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "ann", name: "Ann" });
  repos = forWorkspace(t.db, ws.id);
  const project = await repos.projects.create({
    name: "Bakery",
    framework: "astro",
    templateId: "blank",
    createdBy: "ann",
  });
  projectId = project.id;
  const pages = JSON.stringify([
    { id: "home", path: "/" },
    { id: "about", path: "/about" },
  ]);
  deps = {
    db: t.db,
    kv: { get: async (key) => kv.get(key) ?? null },
    files: {
      get: async (key) =>
        key.startsWith(`ws/${ws.id}/builds/`) && key.endsWith("/pages.json")
          ? { text: async () => pages }
          : null,
    },
    notifier: { appUrl: "https://app.test", send: async (m) => void mail.push(m) },
  };
}, 60_000);
afterAll(() => t.dispose(), 60_000);
beforeEach(() => {
  kv.clear();
  mail.length = 0;
});

describe("client review", () => {
  it("puts a comment on its page and emails the person who published", async () => {
    await publish();
    await reviewSite(deps, HOST, input);
    const [thread] = await repos.comments.list(projectId);
    expect(thread).toMatchObject({ pageId: "about", nodeId: null, createdBy: null });
    expect(thread?.comments[0]).toMatchObject({
      authorId: null,
      authorName: "Jane",
      guestEmail: "jane@example.com",
      body: "Nice",
    });
    expect(mail).toMatchObject([{ to: "ann@example.com", subject: "Jane commented on Bakery" }]);
  });

  it("records an approval until a new version is online", async () => {
    await publish();
    await reviewSite(deps, HOST, { ...input, comment: null });
    expect(mail[0]?.subject).toBe("Jane approved Bakery");
    expect((await repos.tempLinks.get(projectId))?.approvedBy).toBe("Jane");
    await publish();
    expect((await repos.tempLinks.get(projectId))?.approvedBy).toBeNull();
  });

  it("refuses a wrong key, a link without review, a takedown and an unknown link", async () => {
    const refused = { status: 404 };
    await publish();
    await expect(reviewSite(deps, HOST, { ...input, key: "x" })).rejects.toMatchObject(refused);
    await expect(reviewSite(deps, "other-abcdefghjk", input)).rejects.toMatchObject(refused);
    kv.set(takedownKey(HOST), "");
    await expect(reviewSite(deps, HOST, input)).rejects.toMatchObject(refused);
    kv.clear();
    await publish({ reviewKey: null });
    await expect(reviewSite(deps, HOST, { ...input, key: "" })).rejects.toMatchObject(refused);
    expect(mail).toHaveLength(0);
  });

  it("stops after 30 an hour", async () => {
    await publish();
    const results: string[] = [];
    for (let i = 0; i < 32; i++)
      results.push(
        await reviewSite(deps, HOST, { ...input, comment: null }).then(
          () => "ok",
          (e) => e.code,
        ),
      );
    expect(results.at(-1)).toBe("RATE_LIMITED");
    expect(mail.length).toBeLessThanOrEqual(30);
  }, 30_000);
});
