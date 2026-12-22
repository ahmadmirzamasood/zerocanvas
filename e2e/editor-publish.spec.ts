/**
 * P9-2: publish a temporary link from the editor, open it as a visitor, then take it offline.
 * The build sandbox is a stand-in locally (workers/jobs/src/local-sandbox.ts).
 */
import { expect, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("publish a temporary link and take it offline", async ({ page, context, browser }) => {
  await openNewProject(page, context, { name: "Café site", templateId: "landing" });
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish" });
  // Free: links last up to 7 days and can't have a password.
  await expect(dialog.getByLabel("Password (optional)")).toBeDisabled();
  await expect(dialog.getByLabel("Expires after").getByRole("option")).toHaveText([
    "1 day",
    "7 days",
  ]);
  if (shots) await page.screenshot({ path: `${shots}/publish-new.png` });
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByText(/^Online until/)).toBeVisible({ timeout: 60_000 });
  if (shots) await page.screenshot({ path: `${shots}/publish-online.png` });

  const url = await dialog.getByRole("link", { name: "Open link" }).getAttribute("href");
  expect(url).toMatch(/^http:\/\/cafe-site-[a-z0-9]{10}\.localhost:8791$/);
  const visitor = await (await browser.newContext()).newPage();
  const response = await visitor.goto(url ?? "");
  expect(response?.headers()["x-robots-tag"]).toContain("noindex");
  await expect(visitor.getByRole("link", { name: "Made with ZeroCanvas" })).toBeVisible();
  if (shots) await visitor.screenshot({ path: `${shots}/publish-visitor.png` });

  await dialog.getByRole("button", { name: "Take offline" }).click();
  await expect(dialog.getByRole("button", { name: "Create link" })).toBeVisible();
  await expect(async () => {
    expect((await visitor.goto(url ?? ""))?.status()).toBe(404);
  }).toPass({ timeout: 60_000 });
});
