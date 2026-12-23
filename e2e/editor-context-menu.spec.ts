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

// P11-19: a closed menu used to stay on the page while it faded out. A right-click on that spot
// landed on the old menu and was lost, which made the test above fail in CI. Slowing down any
// closing animation makes that certain.
test("right-click works where a menu has just closed", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Quick menus", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  await expect(sections(page)).toHaveCount(3);
  await page.addStyleTag({
    content:
      '[data-slot^="context-menu"][data-state="closed"] { animation-duration: 3s !important; }',
  });

  // This menu opens from the layers panel and reaches over the canvas beside the frame.
  await page
    .getByRole("tree", { name: "Desktop layers" })
    .getByRole("button", { name: /^Features/ })
    .first()
    .click({ button: "right" });
  const openMenu = page.locator('[role="menu"][data-state="open"]');
  const frame = await page.locator('[data-frame="desktop"]').boundingBox();
  const menu = await openMenu.boundingBox();
  if (!frame || !menu) throw new Error("no box");
  const spot = { x: frame.x - 40, y: menu.y + menu.height / 2 };
  expect(spot.x).toBeGreaterThan(menu.x);
  expect(spot.x).toBeLessThan(menu.x + menu.width);
  await openMenu.getByRole("menuitem", { name: /Delete selection/ }).click();
  await expect(sections(page)).toHaveCount(2);

  await page.mouse.click(spot.x, spot.y, { button: "right" });
  await expect(openMenu).toHaveAttribute("aria-label", "Canvas actions", { timeout: 5_000 });
});
