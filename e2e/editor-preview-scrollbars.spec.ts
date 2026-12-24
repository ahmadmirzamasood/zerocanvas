/**
 * P11-27: Preview frames with scrollbars that take up space, as on Windows. Playwright hides
 * scrollbars in headless Chromium, which hid this bug. The launch option applies to a whole
 * worker, so this test has its own file.
 */
import { expect, test } from "@playwright/test";
import { openNewProject } from "./helpers";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("preview: a page taller than its frame scrolls down but not sideways", async ({
  page,
  context,
}) => {
  // Short enough that the page is taller than every frame.
  await page.setViewportSize({ width: 1600, height: 320 });
  await openNewProject(page, context, { name: "Preview scrollbars", templateId: "saas" });
  // The premise: scrollbars take up space in this browser.
  const scrollbar = await page.evaluate(() => {
    const el = document.createElement("div");
    el.style.cssText = "position:absolute;width:100px;height:100px;overflow:scroll";
    document.body.append(el);
    const width = el.offsetWidth - el.clientWidth;
    el.remove();
    return width;
  });
  expect(scrollbar).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("radio", { name: "Side by side" }).click();
  for (const [bp, width] of [
    ["Desktop", 1200],
    ["Tablet", 810],
    ["Mobile", 390],
  ] as const) {
    const frame = page.frameLocator(`iframe[title="Preview at ${bp}"]`);
    await expect(frame.getByRole("heading", { level: 1 })).toBeVisible();
    const root = frame.locator("html");
    const size = await root.evaluate((el) => ({
      visible: el.clientWidth,
      content: el.scrollWidth,
      tall: el.scrollHeight > el.clientHeight,
    }));
    expect.soft(size, bp).toEqual({ visible: width, content: width, tall: true });
    // It still scrolls down with the wheel.
    await page.locator(`iframe[title="Preview at ${bp}"]`).hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(() => root.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  }
  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/preview-scrollbars.png` });
});
