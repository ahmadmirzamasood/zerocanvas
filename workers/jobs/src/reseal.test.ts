import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import { openSecret, sealSecret } from "@zerocanvas/integrations";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resealIntegrations } from "./reseal.ts";

const OLD = "old-integrations-key-0123456789abcdefgh";
const NEW = "2:new-integrations-key-0123456789abcdefgh";
let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(() => t?.dispose());

it("moves every workspace's tokens to the new key, so the old one can go (T7)", async () => {
  const all = [];
  for (const id of ["ann", "bo"]) {
    await insertTestUser(t.d1, { id, email: `${id}@example.com` });
    const ws = await workspacesRepo(t.db).ensurePersonal({ userId: id, name: id });
    const bind = { workspaceId: ws.id, provider: "github" };
    const repos = forWorkspace(t.db, ws.id);
    await repos.integrations.put("github", {
      encryptedToken: await sealSecret(`ghs_token-of-${id}`, OLD, bind),
    });
    all.push({ repos, bind, id });
  }
  await all[0]?.repos.integrations.put("vercel", { encryptedToken: "v2.9.lost.key.x.y" });

  const both = `${NEW} ${OLD}`;
  expect(await resealIntegrations(t.db, both)).toEqual({ tokens: 3, resealed: 2, failed: 1 });
  expect(await resealIntegrations(t.db, both)).toEqual({ tokens: 3, resealed: 0, failed: 1 });
  for (const { repos, bind, id } of all) {
    const row = await repos.integrations.get("github");
    expect(await openSecret(row?.encryptedToken ?? "", NEW, bind)).toBe(`ghs_token-of-${id}`);
  }
  const { results } = await t.d1.prepare("SELECT * FROM integrations").all();
  expect(JSON.stringify(results)).not.toContain("token-of");
});
