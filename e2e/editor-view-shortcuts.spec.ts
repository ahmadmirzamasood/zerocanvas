/**
 * P4B-9: view and layer shortcuts. Shift+2 zooms to the selection on the editing breakpoint,
 * Mod+Shift+H hides it there (one undo step) and Mod+Shift+L locks it, as the Layers panel's
 * buttons do. All three are in the shortcut sheet.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const tree = (page: Page, bp: string) => page.getByRole("tree", { name: `${bp} layers` });
const top = (page: Page, bp: string) => tree(page, bp).locator('[data-depth="1"]');
const section = (page: Page, bp: string, n: number) =>
  page.locator(`[data-frame="${bp}"] main > section`).nth(n);
const box = async (l: Locator) => {
  const b = await l.boundingBox();
  if (!b) throw new Error("not rendered");
  return b;
};
const centre = async (l: Locator) => {
  const b = await box(l);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

test("Shift+2 zooms to the selection, Mod+Shift+H hides it, Mod+Shift+L locks it", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "View shortcuts", templateId: "landing" });
  const zoom = page.getByTestId("zoom-level");
  const viewport = page.getByTestId("canvas-viewport");
  await expect(zoom).not.toHaveText("100%");
  const fitted = await zoom.textContent();

  // Nothing selected: Shift+2 does nothing.
  await page.keyboard.press("Shift+Digit2");
  await expect(zoom).toHaveText(fitted ?? "");

  // Select Features; Shift+2 centres the Desktop copy and zooms in on it.
  await top(page, "Desktop")
    .nth(1)
    .getByRole("button", { name: /^Features/ })
    .click();
  await page.keyboard.press("Shift+Digit2");
  await expect(zoom).not.toHaveText(fitted ?? "");
  const mid = await centre(viewport);
  await expect
    .poll(async () => {
      const c = await centre(section(page, "desktop", 1));
      return Math.max(Math.abs(c.x - mid.x), Math.abs(c.y - mid.y));
    })
    .toBeLessThan(2);

  // On Mobile the same selection is centred in the Mobile frame instead.
  await page.keyboard.press("Alt+Digit3");
  await page.keyboard.press("Shift+Digit2");
  await expect
    .poll(async () => {
      const c = await centre(section(page, "mobile", 1));
      return Math.max(Math.abs(c.x - mid.x), Math.abs(c.y - mid.y));
    })
    .toBeLessThan(2);

  // Mod+Shift+H hides Features on Mobile only, as the panel's eye button would.
  await page.keyboard.press("Control+Shift+h");
  await expect(section(page, "mobile", 1)).toBeHidden();
  await expect(section(page, "desktop", 1)).toBeVisible();
  await expect(section(page, "tablet", 1)).toBeVisible();
  await top(page, "Mobile").nth(1).hover();
  await expect(
    top(page, "Mobile").nth(1).getByRole("button", { name: "Show Features on Mobile" }),
  ).toHaveAttribute("aria-pressed", "true");
  // One undo step, and redo brings it back.
  await page.keyboard.press("Control+z");
  await expect(section(page, "mobile", 1)).toBeVisible();
  await page.keyboard.press("Control+Shift+z");
  await expect(section(page, "mobile", 1)).toBeHidden();
  // Pressed again with the layer still selected, it shows it.
  await page.keyboard.press("Control+Shift+h");
  await expect(section(page, "mobile", 1)).toBeVisible();

  // Mod+Shift+L locks Features: the panel shows it, and the canvas can't pick it.
  // Back on Desktop with the whole page in view, so the section can be clicked.
  await page.keyboard.press("Alt+Digit1");
  await page.keyboard.press("Shift+Digit1");
  await expect(zoom).toHaveText(fitted ?? "");
  await page.keyboard.press("Control+Shift+l");
  await expect(
    top(page, "Desktop").nth(1).getByRole("button", { name: "Unlock Features" }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(top(page, "Desktop").nth(1)).toHaveAttribute("aria-selected", "false");
  const features = await box(section(page, "desktop", 1));
  await page.mouse.click(features.x + 8, features.y + 8);
  await expect(top(page, "Desktop").nth(1)).toHaveAttribute("aria-selected", "false");
  // Selected from the panel, Mod+Shift+L unlocks it and the canvas picks it again.
  await top(page, "Desktop")
    .nth(1)
    .getByRole("button", { name: /^Features/ })
    .click();
  await page.keyboard.press("Control+Shift+l");
  await expect(
    top(page, "Desktop").nth(1).getByRole("button", { name: "Lock Features" }),
  ).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await page.mouse.click(features.x + 8, features.y + 8);
  await expect(top(page, "Desktop").nth(1)).toHaveAttribute("aria-selected", "true");

  // The shortcut sheet lists all three.
  await page.keyboard.press("Shift+Slash");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet.getByRole("region", { name: "View" })).toContainText("Zoom to selection");
  await expect(sheet.getByRole("region", { name: "Arrange" })).toContainText(
    "Hide or show on Desktop",
  );
  await expect(sheet.getByRole("region", { name: "Arrange" })).toContainText("Lock or unlock");
});
