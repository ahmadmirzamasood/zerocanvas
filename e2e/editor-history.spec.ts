/**
 * P8-2: History end to end. Naming the current version saves it as a revision (live in the
 * History tab); a revision opens read-only on the canvas; Compare lists what changed; Restore brings the
 * old version back as a new revision while every older revision stays, and Undo takes the
 * restore back. Another user can't list or download this project's revisions (T1).
 */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject, signInWithMock, unique } from "./helpers";

type Doc = { nodes: Record<string, { id: string; tag: string }> };
const readDoc = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __zerocanvasDoc: () => unknown }).__zerocanvasDoc(),
  ) as Promise<Doc>;
const applyOps = (page: Page, ops: unknown[]) =>
  page.evaluate(
    (o) =>
      (window as unknown as { __zerocanvasApply: (x: unknown) => unknown }).__zerocanvasApply(o),
    ops,
  );
const frame = (page: Page) => page.locator('[data-zc-frame="desktop"]');

test("revisions, preview, compare, non-destructive restore and undo", async ({
  page,
  context,
  browser,
}) => {
  const projectId = await openNewProject(page, context, {
    name: "History site",
    templateId: "landing",
  });
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText(/No saved versions yet/)).toBeVisible();

  // Naming the current version saves it as its own revision, and it shows up live.
  // (MCP writes become revisions the same way; workers/mcp/src/mcp.integration.test.ts.)
  const versions = page.getByTestId("history-version");
  await page
    .getByRole("listitem")
    .filter({ has: page.getByText("Current version") })
    .hover();
  await page.getByRole("button", { name: "Name this version" }).click();
  await page.getByRole("textbox", { name: "Version name" }).fill("Add a hero section");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(versions.filter({ hasText: "Add a hero section" })).toBeVisible();

  // Later edit (not yet saved as a revision): the template's heading is deleted.
  const h1 = Object.values((await readDoc(page)).nodes).find((n) => n.tag === "h1");
  if (!h1) throw new Error("template changed");
  await applyOps(page, [{ op: "deleteNode", nodeId: h1.id }]);
  await expect(frame(page).locator("h1")).toHaveCount(0);

  // Preview the named version: read-only, heading back on the canvas.
  await versions.filter({ hasText: "Add a hero section" }).click();
  await expect(page.getByTestId("viewing-version")).toBeVisible();
  await expect(frame(page).locator("h1")).toHaveCount(1);
  // Read-only: nothing can be inserted while an old version is shown.
  await expect(
    page
      .getByRole("toolbar", { name: /insert/i })
      .getByRole("button")
      .first(),
  ).toBeDisabled();
  await page.screenshot({ path: "test-results/history/preview.png" });

  // Compare the named version with the current one.
  await page.getByRole("button", { name: "Compare" }).click();
  await versions.filter({ hasText: "Add a hero section" }).click();
  await versions.filter({ hasText: "Current version" }).click();
  const result = page.getByTestId("compare-result");
  await expect(result.getByTestId("compare-change").filter({ hasText: "Removed" })).toHaveCount(1);
  await expect(result.getByTestId("compare-change")).toHaveCount(1);
  await expect(result).toContainText("Launch something people love");
  await page.screenshot({ path: "test-results/history/compare.png" });
  await page.getByRole("button", { name: "Done" }).click();

  // Restore: the old version comes back as a new revision; nothing older disappears.
  const countBefore = await versions.count();
  await page.getByRole("button", { name: "Restore this version" }).click();
  await expect(page.getByTestId("viewing-version")).toHaveCount(0);
  await expect(frame(page).locator("h1")).toHaveCount(1);
  await expect(versions.first()).toContainText("Current version");
  await expect(versions.nth(1)).toContainText("Restored the version from");
  // The pending edit (the deleted heading) was saved first, as its own revision.
  await expect(versions.filter({ hasText: "Deleted 1 layer" })).toHaveCount(1);
  await expect(versions.filter({ hasText: "Add a hero section" })).toHaveCount(1);
  expect(await versions.count()).toBe(countBefore + 2);
  await page.screenshot({ path: "test-results/history/restored.png" });

  // Undo takes the restore back (it was one ordinary transaction).
  await page.keyboard.press("Control+z");
  await expect(frame(page).locator("h1")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+z");
  await expect(frame(page).locator("h1")).toHaveCount(1);

  // Another user can't see this history (T1).
  const listed = (await (
    await context.request.get(`/api/projects/${projectId}/revisions`)
  ).json()) as { revisions: { id: string }[] };
  const revisionId = listed.revisions.at(-1)?.id ?? "";
  expect(
    (
      await context.request.get(`/api/projects/${projectId}/revisions/${revisionId}/snapshot`)
    ).status(),
  ).toBe(200);
  const origin = new URL(page.url()).origin;
  const other = await browser.newContext({ baseURL: origin });
  await signInWithMock(await other.newPage(), unique("other"));
  expect((await other.request.get(`/api/projects/${projectId}/revisions`)).status()).toBe(404);
  expect(
    (
      await other.request.get(`/api/projects/${projectId}/revisions/${revisionId}/snapshot`)
    ).status(),
  ).toBe(404);
  await other.close();
});

test("named versions: name the current version, rename, and Free's limit of 3", async ({
  page,
  context,
}) => {
  await openNewProject(page, context, { name: "Named site", templateId: "landing" });
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByTestId("history-retention")).toContainText(
    "Your plan keeps 7 days of history and 3 named versions per project (0 used).",
  );
  const versions = page.getByTestId("history-version");
  const nameCurrent = async (name: string) => {
    await page
      .getByRole("listitem")
      .filter({ has: page.getByText("Current version") })
      .hover();
    await page.getByRole("button", { name: "Name this version" }).click();
    await page.getByRole("textbox", { name: "Version name" }).fill(name);
    await page.getByRole("button", { name: "Save name" }).click();
  };
  for (const [i, name] of ["v1 sent to client", "v2", "v3"].entries()) {
    if (i > 0)
      await applyOps(page, [{ op: "setSettings", settings: { lang: ["de", "fr"][i - 1] } }]);
    await nameCurrent(name);
    await expect(versions.filter({ hasText: name })).toHaveCount(1);
  }
  await expect(page.getByLabel("Named version")).toHaveCount(3);
  await expect(page.getByTestId("history-retention")).toContainText("(3 used)");
  await page.screenshot({ path: "test-results/history/named.png" });

  // A fourth is refused by the plan, with what to do.
  await applyOps(page, [{ op: "setSettings", settings: { lang: "it" } }]);
  await nameCurrent("v4");
  await expect(
    page.getByRole("alert").filter({ hasText: "keeps 3 named versions per project" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // Unnaming one frees a slot; renaming doesn't use one.
  const v2 = page.getByRole("listitem").filter({ has: page.getByText("v2", { exact: true }) });
  await v2.hover();
  await v2.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("button", { name: "Unname" }).click();
  await expect(page.getByLabel("Named version")).toHaveCount(2);
  await nameCurrent("v4");
  await expect(versions.filter({ hasText: "v4" })).toHaveCount(1);
  await expect(page.getByTestId("history-retention")).toContainText("(3 used)");
});
