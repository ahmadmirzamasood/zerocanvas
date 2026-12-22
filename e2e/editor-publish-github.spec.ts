/**
 * P9-4: the GitHub tab of the Publish dialog. Publishing to GitHub is Pro, which can't be bought
 * yet, and needs the owner's GitHub App, so everything after the Free note runs against mocked
 * answers. The server and the job are tested in github.test.ts and publish.test.ts.
 */
import { expect, test } from "@playwright/test";
import type { GitHubPublishStatus } from "@zerocanvas/protocol";
import { openNewProject } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("publish to GitHub, and agree to build on someone else's changes", async ({
  page,
  context,
}) => {
  await openNewProject(page, context, { name: "Bakery", templateId: "landing" });
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await expect(dialog.getByText(/^Publishing to GitHub is part of Pro/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/github-free.png` });

  const status: GitHubPublishStatus = {
    allowed: true,
    available: true,
    account: null,
    target: null,
    run: null,
  };
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/projects/*/github", async (route) => {
    if (route.request().method() === "POST") {
      const input = route.request().postDataJSON();
      sent.push(input);
      status.target = { repoId: input.repoId, branch: input.branch };
      status.run = input.acceptedHead
        ? { state: "done", url: "https://github.com/jane/bakery", at: "2026-12-05T10:00:00Z" }
        : {
            state: "failed",
            message: "This branch has changes that ZeroCanvas didn't make.",
            movedTo: "a".repeat(40),
          };
    }
    await route.fulfill({ json: status });
  });
  const reopen = async () => {
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Publish" }).click();
    await dialog.getByRole("tab", { name: "GitHub" }).click();
  };
  await reopen();
  await expect(dialog.getByRole("link", { name: "Connect GitHub" })).toHaveAttribute(
    "href",
    /^\/api\/integrations\/github\/connect\?project=/,
  );
  if (shots) await page.screenshot({ path: `${shots}/github-connect.png` });

  status.account = {
    login: "jane",
    repos: [
      { id: 1, name: "jane/notes", branch: "main" },
      { id: 2, name: "jane/bakery", branch: "trunk" },
    ],
  };
  await reopen();
  await dialog.getByLabel("Repository").selectOption("jane/bakery");
  await expect(dialog.getByLabel("Branch")).toHaveValue("trunk");
  await dialog.getByRole("button", { name: "Publish to GitHub" }).click();
  await expect(dialog.getByText(/changes that ZeroCanvas didn't make/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/github-moved.png` });
  await dialog.getByRole("button", { name: "Publish on top" }).click();
  await expect(dialog.getByRole("link", { name: "See the commit" })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/github-done.png` });
  expect(sent).toMatchObject([
    { repoId: 2, branch: "trunk" },
    { repoId: 2, branch: "trunk", acceptedHead: "a".repeat(40) },
  ]);
});
