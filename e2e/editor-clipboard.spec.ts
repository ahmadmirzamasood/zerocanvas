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
  await expect(other.locator('[data-frame="desktop"] main > p')).toHaveText("Hello from elsewhere");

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

const SVG_BLUE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#2563eb"/></svg>';

test("an image pasted into another project keeps its file (P4B-12)", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Images A", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");

  // Upload an image and insert it; the new image layer is selected.
  await page.getByRole("tab", { name: "Assets" }).click();
  const panel = page.getByTestId("assets-panel");
  await panel.getByLabel("Choose images to upload").setInputFiles({
    name: "blue.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(SVG_BLUE),
  });
  await panel.getByRole("button", { name: "Insert blue.svg" }).click();
  await expect(page.locator('[data-frame="desktop"] main img')).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+c");

  // Another project of the same workspace.
  const res = await context.request.post("/api/projects", {
    data: { name: "Images B", framework: "nextjs", templateId: "blank" },
    headers: { origin: new URL(page.url()).origin },
  });
  expect(res.status()).toBe(201);
  const { project } = (await res.json()) as { project: { id: string } };
  const other = await context.newPage();
  await other.setViewportSize({ width: 1600, height: 1000 });
  await other.goto(`/p/${project.id}`);
  await expect(other.getByTestId("sync-status")).toHaveText("Online");
  await expect(other.getByTestId("zoom-level")).not.toHaveText("100%");
  await other.keyboard.press("ControlOrMeta+v");

  // The image keeps its file: served to project B, which now lists the asset too.
  const img = other.locator('[data-frame="desktop"] main img');
  await expect(img).toHaveCount(1);
  await expect(img).toHaveAttribute(
    "src",
    new RegExp(`^/api/projects/${project.id}/files/assets/[0-9a-f]{64}\\.svg`),
  );
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(40);
  await expect(other.getByRole("status").filter({ hasText: "placeholder" })).toHaveCount(0);
  await other.getByRole("tab", { name: "Assets" }).click();
  await expect(
    other.getByTestId("assets-panel").getByRole("button", { name: "Insert blue.svg" }),
  ).toBeVisible();
  // The storage meter counts the shared file once.
  const usage = await other.request.get(`/api/projects/${project.id}/assets`);
  expect(((await usage.json()) as { usage: { files: number } }).usage.files).toBe(1);
  await other.screenshot({ path: "test-results/clipboard-image-pasted.png" });

  // The paste, asset included, is one undo step.
  await other.keyboard.press("Escape");
  await other.keyboard.press("ControlOrMeta+z");
  await expect(img).toHaveCount(0);
  await expect(
    other.getByTestId("assets-panel").getByRole("button", { name: "Insert blue.svg" }),
  ).toHaveCount(0);
});

// P11-16: the palette fades out for 200 ms after a command runs. Its search box must not keep the
// focus for that time, or a quick paste lands in it and is lost.
test("a paste right after a palette command goes to the page", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Quick paste", templateId: "landing" });
  await selectLayer(page, /^Hero/);
  await page.keyboard.press("ControlOrMeta+c");
  // A slow fade, so the paste always arrives while the palette is closing.
  await page.addStyleTag({
    content: '[data-slot="dialog-content"] { animation-duration: 30s !important; }',
  });

  await page.getByRole("button", { name: "Commands" }).click();
  await page.keyboard.type("add page");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await sections(page)).length).toBe(0);
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await sections(page)).length).toBe(1);
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveAttribute(
    "data-state",
    "closed",
  );
});
