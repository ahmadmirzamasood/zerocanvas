import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDb, insertTestUser, type TestDb } from "../testing.ts";
import { forWorkspace, LIMIT_REACHED, workspacesRepo } from "./index.ts";

let t: TestDb;
let a: ReturnType<typeof forWorkspace>;
let b: ReturnType<typeof forWorkspace>;
let projects: string[];

beforeAll(async () => {
  t = await createTestDb();
  for (const u of ["ann", "bo"]) await insertTestUser(t.d1, { id: u, email: `${u}@example.com` });
  const ws = async (u: string) =>
    forWorkspace(t.db, (await workspacesRepo(t.db).ensurePersonal({ userId: u, name: u })).id);
  [a, b] = [await ws("ann"), await ws("bo")];
  projects = [];
  for (const name of ["one", "two", "three"])
    projects.push(
      (
        await a.projects.create({
          name,
          framework: "nextjs",
          templateId: "blank",
          createdBy: "ann",
        })
      ).id,
    );
}, 60_000);
afterAll(() => t?.dispose());

const save = (i: number, host: string, build: string, expiresIn = 60_000, max = 1) =>
  a.tempLinks.save(
    {
      projectId: projects[i] ?? "",
      host,
      nextBuildId: build,
      passwordHash: null,
      reviewKey: null,
      badge: true,
      expiresAt: new Date(Date.now() + expiresIn),
    },
    max,
  );

it("keeps a project's address, and only the newest build goes live", async () => {
  expect(await save(0, "one-a", "b1")).toMatchObject({ host: "one-a", buildId: null });
  expect(await save(0, "one-b", "b2")).toMatchObject({ host: "one-a", nextBuildId: "b2" });
  expect(await a.tempLinks.activate("b1")).toBeNull();
  expect(await a.tempLinks.activate("b2")).toMatchObject({ buildId: "b2" });
  // The next build doesn't replace the live one until it is ready.
  expect(await save(0, "x", "b3")).toMatchObject({ buildId: "b2", nextBuildId: "b3" });
});

it("holds the plan's limit, also under concurrent requests; expired links don't count", async () => {
  expect(await save(1, "two-a", "b4")).toBe(LIMIT_REACHED);
  await save(0, "x", "b5", -1);
  const both = await Promise.all([save(1, "two-a", "b6"), save(2, "three-a", "b7")]);
  expect(both.filter((r) => r === LIMIT_REACHED)).toHaveLength(1);
});

it("is invisible to other workspaces (T1)", async () => {
  const projectId = projects[0] ?? "";
  expect(await b.tempLinks.get(projectId)).toBeNull();
  expect(await b.tempLinks.activate("b5")).toBeNull();
  expect(await b.tempLinks.remove(projectId)).toBeNull();
  const taken = {
    projectId,
    host: "mine",
    nextBuildId: "evil",
    passwordHash: null,
    reviewKey: null,
    badge: false,
  };
  expect(await b.tempLinks.save({ ...taken, expiresAt: new Date(Date.now() + 9e6) }, 9)).toBe(
    LIMIT_REACHED,
  );
  expect((await a.tempLinks.remove(projectId))?.nextBuildId).toBe("b5");
});
