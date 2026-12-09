/** P4B-13: right-click opens the registry commands for a layer or for empty canvas. */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const sections = (page: Page) => page.locator('[data-frame="desktop"] main > section');

test("right-click menus on the canvas and in the layers panel", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Context menu", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  await expect(sections(page)).toHaveCount(3);

  // A layer: right-click selects it and lists its commands with their shortcuts.
  const b = await sections(page).nth(1).boundingBox();
  if (!b) throw new Error("no section box");
  await page.mouse.click(b.x + 10, b.y + 10, { button: "right" });
  const layerMenu = page.getByRole("menu", { name: "Layer actions" });
  await expect(layerMenu).toBeVisible();
  await expect(layerMenu.getByRole("menuitem", { name: /Duplicate selection/ })).toContainText(
    /Ctrl\+D|⌘D/,
  );
  await layerMenu.getByRole("menuitem", { name: /Duplicate selection/ }).click();
  await expect(layerMenu).toBeHidden();
  await expect(sections(page)).toHaveCount(4);

  // A layers-panel row: right-click selects that row, and Delete removes it.
  const tree = page.getByRole("tree", { name: "Desktop layers" });
  await tree
    .getByRole("button", { name: /^Features/ })
    .first()
    .click({ button: "right" });
  // The open menu is modal: Radix hides the rest of the page from the accessibility tree.
  await expect(
    page
      .locator(
        '[role="tree"][aria-label="Desktop layers"] [role="treeitem"][aria-label^="Features"]',
      )
      .first(),
  ).toHaveAttribute("aria-selected", "true");
  await page
    .getByRole("menu", { name: "Layer actions" })
    .getByRole("menuitem", { name: /Delete selection/ })
    .click();
  await expect(sections(page)).toHaveCount(3);

  // Empty canvas: right-click clears the selection; the menu inserts and leads to more.
  const frame = await page.locator('[data-frame="desktop"]').boundingBox();
  if (!frame) throw new Error("no frame box");
  await page.mouse.click(frame.x - 40, frame.y + 200, { button: "right" });
  const canvasMenu = page.getByRole("menu", { name: "Canvas actions" });
  await expect(canvasMenu.getByRole("menuitem", { name: /^Undo/ })).toBeEnabled();
  await canvasMenu.getByRole("menuitem", { name: "Insert" }).hover();
  await page.getByRole("menuitem", { name: /Insert Text/ }).click();
  await expect(page.locator('[data-frame="desktop"] main > p')).toHaveText("Text");

  await page.mouse.click(frame.x - 40, frame.y + 200, { button: "right" });
  await page.getByRole("menuitem", { name: /Keyboard shortcuts/ }).click();
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
});
