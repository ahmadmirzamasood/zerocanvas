import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { ownClientIp, signInWithMock, unique } from "./helpers";

// Settings → Account (P10-5): data export, and account deletion (SECURITY T12).
const shots = process.env.ZEROCANVAS_SCREENSHOTS;
const ORIGIN = new URL(process.env.ZEROCANVAS_E2E_BASE_URL ?? "http://localhost:3000").origin;

test("download your data, then delete the account; signing in again starts empty", async ({
  page,
  context,
}) => {
  await ownClientIp(context);
  const email = unique("leaver");
  await signInWithMock(page, email);
  const created = await context.request.post("/api/projects", {
    data: { name: "Kept in the export", framework: "nextjs", templateId: "landing" },
    headers: { origin: ORIGIN },
  });
  expect(created.status()).toBe(201);
  const { project } = (await created.json()) as { project: { id: string } };

  await page.goto("/settings/account");
  await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("download-data").click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^zerocanvas-export-\d{4}-\d{2}-\d{2}\.json$/);
  const data = JSON.parse(readFileSync((await download.path()) ?? "", "utf8"));
  expect(data).toMatchObject({ format: "zerocanvas-account-export", user: { email } });
  expect(data.workspaces[0].projects).toContainEqual(
    expect.objectContaining({ id: project.id, name: "Kept in the export" }),
  );
  if (shots) await page.screenshot({ path: `${shots}/account.png`, fullPage: true });

  // The button stays off until the address is typed; a wrong one never reaches the server.
  await expect(async () => {
    await page.getByRole("button", { name: "Delete account…" }).click({ timeout: 5_000 });
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  const confirm = page.getByRole("button", { name: "Delete account", exact: true });
  await page.getByLabel(/to confirm/).fill("someone@else.example");
  await expect(confirm).toBeDisabled();
  await page.getByLabel(/to confirm/).fill(email.toUpperCase());
  await expect(confirm).toBeEnabled();
  if (shots) await page.screenshot({ path: `${shots}/account-delete-dialog.png` });
  await confirm.click();
  await expect(page).toHaveURL(/\/sign-in\?deleted=1/, { timeout: 30_000 });
  await expect(page.getByRole("status")).toContainText("Your account and everything in it");
  if (shots) await page.screenshot({ path: `${shots}/account-deleted.png` });

  // The old session no longer works.
  expect((await context.request.get("/api/projects")).status()).toBe(401);

  // The same address can sign up again, and gets a new, empty account.
  await signInWithMock(page, email);
  const list = await context.request.get("/api/projects");
  expect(list.status()).toBe(200);
  expect(((await list.json()) as { projects: unknown[] }).projects).toEqual([]);
});
