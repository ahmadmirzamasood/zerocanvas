/**
 * P9-5: the Vercel tab of the Publish dialog. It needs the owner's Vercel integration, so its
 * answers are mocked here. The server and the job are tested in vercel.test.ts and publish.test.ts.
 */
import { expect, test } from "@playwright/test";
import type { VercelPublishStatus } from "@zerocanvas/protocol";
import { openNewProject } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("publish to Vercel, see why a build failed and open the site", async ({ page, context }) => {
  await openNewProject(page, context, { name: "Bakery", templateId: "landing" });
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish" });
  const tab = dialog.getByRole("tab", { name: "Vercel" });
  await tab.click();
  await expect(dialog.getByText("Vercel isn't set up on this server yet.")).toBeVisible();

  const status: VercelPublishStatus = {
    available: true,
    connected: false,
    badge: true,
    repository: null,
    via: "direct",
    run: null,
    logs: [],
  };
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/projects/*/vercel", async (route) => {
    if (route.request().method() === "POST") {
      sent.push(route.request().postDataJSON());
      status.run = { state: "running" };
    }
    await route.fulfill({ json: status });
  });
  const reopen = async () => {
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Publish" }).click();
    await tab.click();
  };
  await reopen();
  await expect(dialog.getByRole("link", { name: "Connect Vercel" })).toHaveAttribute(
    "href",
    /^\/api\/integrations\/vercel\/connect\?project=/,
  );
  if (shots) await page.screenshot({ path: `${shots}/vercel-connect.png` });

  status.connected = true;
  status.repository = { name: "jane/bakery", branch: "main" };
  await reopen();
  await dialog.getByLabel("Publish", { exact: true }).selectOption("github");
  await dialog.getByRole("button", { name: "Publish to Vercel" }).click();
  await expect(dialog.getByText(/^Publishing to Vercel/)).toBeVisible();
  expect(sent).toMatchObject([{ via: "github" }]);

  // The dialog follows the build by itself.
  status.via = "github";
  status.run = { state: "failed", message: "Command exited with 1", movedTo: null };
  status.logs = ["npm run build", "Error: Page not found"];
  await expect(dialog.getByText("Error: Page not found")).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/vercel-failed.png` });
  status.run = { state: "done", url: "https://bakery.vercel.app", at: "2026-12-05T10:00:00Z" };
  status.logs = [];
  await reopen();
  await expect(dialog.getByRole("link", { name: "bakery.vercel.app" })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/vercel-done.png` });
});
