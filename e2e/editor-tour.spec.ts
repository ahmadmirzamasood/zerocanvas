import { expect, test } from "@playwright/test";
import { openNewProject, ownClientIp, signInWithMock, unique } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("the editor tour steps through each area, by mouse and keyboard, and is remembered", async ({
  page,
  context,
}) => {
  // Without motion the highlight jumps straight to each area (and the screenshots show it there).
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openNewProject(page, context, { name: "Tour", templateId: "landing" });
  const button = page.getByRole("button", { name: "Take the tour" });
  await expect(page.getByTestId("tour-dot")).toBeVisible();

  const tour = page.getByRole("dialog");
  // A click before hydration does nothing in dev: click until the tour opens.
  await expect(async () => {
    if (!(await tour.isVisible())) await button.click();
    await expect(tour).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await expect(tour).toHaveAccessibleName("This is your canvas");
  await expect(tour).toContainText("1 of 6");
  await expect(tour).toBeFocused();
  await expect(page.getByTestId("tour-highlight")).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/tour-canvas.png` });

  await tour.getByRole("button", { name: "Next" }).click();
  await expect(tour).toHaveAccessibleName("Add layers");
  await page.keyboard.press("ArrowRight");
  await expect(tour).toHaveAccessibleName("Layers, pages and more");
  if (shots) await page.screenshot({ path: `${shots}/tour-left-panel.png` });
  await page.keyboard.press("ArrowLeft");
  await expect(tour).toHaveAccessibleName("Add layers");
  if (shots) await page.screenshot({ path: `${shots}/tour-insert.png` });
  for (let i = 0; i < 4; i++) await tour.getByRole("button", { name: "Next" }).click();
  await expect(tour).toHaveAccessibleName("Preview and publish");
  await expect(tour.getByRole("button", { name: "Next" })).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/tour-ship.png` });

  // Escape closes it; focus goes back to the button that opened it, and the dot is gone.
  await page.keyboard.press("Escape");
  await expect(tour).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(page.getByTestId("tour-dot")).toHaveCount(0);

  // Remembered in this browser, and still in the command palette.
  await page.reload();
  await expect(page.getByTestId("sync-status")).toHaveText("Online");
  await expect(button).toBeVisible();
  await expect(page.getByTestId("tour-dot")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Commands" });
  await expect(palette).toBeVisible();
  await page.keyboard.type("tour");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "This is your canvas" })).toBeVisible();
  await page.getByRole("button", { name: "Skip tour" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a new account's dashboard explains where to start", async ({ page, context }) => {
  await ownClientIp(context);
  await signInWithMock(page, unique("empty"));
  await expect(page.getByRole("heading", { name: "Start your first site" })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/dashboard-empty.png`, fullPage: true });
});
