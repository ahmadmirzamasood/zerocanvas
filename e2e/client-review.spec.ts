/**
 * P9-3: someone with a temporary link comments on a page and approves the site, without an
 * account. The owner gets an email for each and sees the comment in the editor.
 */
import { expect, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("a client comments and approves on a temporary link", async ({ page, context, browser }) => {
  const projectId = await openNewProject(page, context, { name: "Bakery", templateId: "landing" });
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish" });
  await expect(dialog.getByLabel("Let visitors comment and approve")).toBeDisabled();
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByText(/^Online until/)).toBeVisible({ timeout: 60_000 });
  const url = (await dialog.getByRole("link", { name: "Open link" }).getAttribute("href")) ?? "";

  const visitor = await (await browser.newContext()).newPage();
  const feedback = visitor.getByRole("button", { name: "Give feedback" });
  await visitor.goto(url);
  await expect(visitor.getByRole("link", { name: "Made with ZeroCanvas" })).toBeVisible();
  await expect(feedback).toHaveCount(0);

  // Client review is Pro, which can't be bought yet.
  const origin = new URL(page.url()).origin;
  const on = await page.request.post(`/api/dev/review/${projectId}`, { headers: { origin } });
  expect(on.ok()).toBe(true);
  await expect(async () => {
    await visitor.goto(url);
    await expect(feedback).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 60_000 });

  await feedback.click();
  await visitor.getByLabel("Name").fill("Jane Client");
  await visitor.getByLabel("Email").fill("jane@example.com");
  await visitor.getByRole("button", { name: "Send" }).click();
  await expect(visitor.getByRole("alert")).toHaveText("Write a comment first.");
  await visitor.getByLabel("Comment on this page").fill("Make the logo bigger <b>please</b>");
  await visitor.getByRole("button", { name: "Send" }).click();
  await expect(visitor.getByRole("status")).toHaveText("Sent. Thank you!");
  await visitor.getByRole("button", { name: "Approve site" }).click();
  await expect(visitor.getByRole("status")).toHaveText("Approved. Thank you!");
  if (shots) await visitor.screenshot({ path: `${shots}/review-visitor.png` });

  // The owner: an email for each, the approval in the dialog and the comment in the editor.
  const session = await (await page.request.get("/api/auth/get-session")).json();
  const mail = await page.request.get(`/api/dev/mail?to=${encodeURIComponent(session.user.email)}`);
  const subjects = ((await mail.json()) as { subject: string }[]).map((m) => m.subject);
  expect(subjects).toContain("Jane Client commented on Bakery");
  expect(subjects).toContain("Jane Client approved Bakery");
  await page.reload();
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(dialog.getByText(/^Approved by Jane Client/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/review-approved.png` });
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Comments" }).click();
  const panel = page.getByRole("region", { name: "Comments" });
  await panel.getByText("Make the logo bigger <b>please</b>").click();
  await expect(panel.getByRole("link", { name: "jane@example.com" })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/review-comment.png` });
});
