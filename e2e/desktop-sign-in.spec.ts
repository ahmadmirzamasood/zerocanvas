import { expect, type Page, test } from "@playwright/test";
import { signInWithBrowser } from "../apps/desktop/src/browser-sign-in.ts";
import { ownClientIp, unique } from "./helpers.ts";

/** Stands in for the desktop shell: its real sign-in code, with `browser` as the user's browser. */
async function asDesktopApp(app: Page, browser: Page) {
  await app.exposeFunction("openBrowserSignIn", (provider: "google" | "github") =>
    signInWithBrowser({
      appOrigin: new URL(app.url()).origin,
      provider,
      openExternal: (url) => browser.goto(url),
    }),
  );
  await app.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.zerocanvasDesktop = { version: 1, signInWithBrowser: w.openBrowserSignIn };
  });
}

test("the desktop app signs in through the browser", async ({ page: app, context, browser }) => {
  await ownClientIp(context);
  const browserContext = await browser.newContext();
  const web = await browserContext.newPage();
  const email = unique("desktop");
  await asDesktopApp(app, web);
  await app.goto("/sign-in");
  await expect(async () => {
    await app.getByRole("button", { name: "Continue with Google" }).click({ timeout: 1_000 });
    await expect(app.getByRole("status")).toContainText("in your browser", { timeout: 1_000 });
  }).toPass();

  await expect(web.getByRole("heading", { name: "Mock Google" })).toBeVisible();
  await web.getByRole("textbox", { name: "Email" }).fill(email);
  await web.getByRole("button", { name: "Continue" }).click();
  await expect(web.getByText(email)).toBeVisible();
  // The app stays on its own page the whole time and isn't signed in until the user confirms.
  await expect(app).toHaveURL(/\/sign-in$/);
  await web.getByRole("button", { name: "Continue to the app" }).click();
  await expect(web.getByRole("heading", { name: "Go back to ZeroCanvas" })).toBeVisible();

  await expect(app).toHaveURL(/\/dashboard$/);
  await browserContext.close();
});

test("a broken desktop sign-in link explains what to do", async ({ page }) => {
  await page.goto("/desktop-sign-in?provider=google&port=80");
  await expect(page.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
});
