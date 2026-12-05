/**
 * P4B-1: copy, cut and paste layers within a page, across pages and across projects, through
 * the system clipboard; plain text pastes as a text layer and a bad payload is ignored.
 */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const sections = (page: Page) =>
  page
    .locator('[data-frame="desktop"] main > section')
    .evaluateAll((els) => els.map((e) => e.getAttribute("data-zc-node")));

const selectLayer = (page: Page, name: RegExp) =>
  page.getByRole("tree", { name: "Desktop layers" }).getByRole("button", { name }).click();

test("copy, cut and paste layers across pages and projects", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Clipboard A", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  const before = await sections(page);
  expect(before).toHaveLength(3);

  // Copy + paste with the copied layer still selected: the copy goes right after it.
  await selectLayer(page, /^Hero/);
  await page.keyboard.press("ControlOrMeta+c");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.length).toBeGreaterThan(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await sections(page)).length).toBe(4);
  const pasted = await sections(page);
  expect(pasted[0]).toBe(before[0]);
  expect(before).not.toContain(pasted[1]);
  expect(pasted[2]).toBe(before[1]);
  // The pasted copy is selected: one undo removes it.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => sections(page)).toEqual(before);

  // Cut removes the layer in one step; undo brings it back; paste puts the cut layer back in.
  await selectLayer(page, /^Hero/);
  await page.keyboard.press("ControlOrMeta+x");
  await expect.poll(async () => (await sections(page)).length).toBe(2);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => sections(page)).toEqual(before);
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await sections(page)).length).toBe(4);

  // Another page of the same project.
  await page.getByRole("button", { name: "Commands" }).click();
  await page.keyboard.type("add page");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await sections(page)).length).toBe(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await sections(page)).length).toBe(1);

  // Another project, same user: the Hero comes along with the variables it uses.
  const res = await context.request.post("/api/projects", {
    data: { name: "Clipboard B", framework: "astro", templateId: "blank" },
    headers: { origin: new URL(page.url()).origin },
  });
  expect(res.status()).toBe(201);
  const { project } = (await res.json()) as { project: { id: string } };
  const other = await context.newPage();
  await other.setViewportSize({ width: 1600, height: 1000 });
  await other.goto(`/p/${project.id}`);
  await expect(other.getByTestId("sync-status")).toHaveText("Online");
  await expect(other.getByTestId("zoom-level")).not.toHaveText("100%");
  // Nothing is selected in a freshly opened project: the paste goes at the end of the page.
  await other.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await sections(other)).length).toBe(1);
  await expect(other.getByRole("status").filter({ hasText: "variables added" })).toBeVisible();

  // Plain text from another app becomes a text layer.
  await other.evaluate(() => navigator.clipboard.writeText("Hello from elsewhere"));
  await other.keyboard.press("Escape");
  await other.keyboard.press("ControlOrMeta+v");
  await expect(other.locator('[data-frame="desktop"] main > p')).toHaveText(
    "Hello from elsewhere",
  );

  // A tampered payload is ignored: its plain text is pasted instead.
  await other.evaluate(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob(['<div data-zerocanvas-clipboard="e30="></div>'], {
          type: "text/html",
        }),
        "text/plain": new Blob(["Just text"], { type: "text/plain" }),
      }),
    ]),
  );
  await other.keyboard.press("Escape");
  await other.keyboard.press("ControlOrMeta+v");
  await expect(other.locator('[data-frame="desktop"] main > p').last()).toHaveText("Just text");
  await expect.poll(async () => (await sections(other)).length).toBe(1);

  // Copy, cut and paste are in the palette and the shortcut sheet.
  await other.keyboard.press("Shift+Slash");
  const sheet = other.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet.getByRole("region", { name: "Edit" })).toContainText("Paste");
  await other.keyboard.press("Escape");
  await other.screenshot({ path: "test-results/clipboard-pasted.png" });
});
