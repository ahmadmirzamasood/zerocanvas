import { expect, type Page, test } from "@playwright/test";
import {
  type StartedSignIn,
  signInWithBrowser,
  startSignIn,
} from "../apps/desktop/src/browser-sign-in.ts";
import { holdBackScripts, ownClientIp, signInWithMock, unique } from "./helpers.ts";

/** Stands in for the desktop shell: its real sign-in code, with `browser` as the user's browser. */
async function asDesktopApp(app: Page, browser: Page) {
  await app.exposeFunction("openBrowserSignIn", (provider: "google" | "github") =>
    signInWithBrowser({
      appOrigin: new URL(app.url()).origin,
      provider,
      openExternal: (url) => browser.goto(url),
    }),
  );
  let email: StartedSignIn | undefined;
  await app.exposeFunction("startEmailSignIn", async () => {
    email = await startSignIn("email");
    return email.path;
  });
  await app.exposeFunction("waitForEmailSignIn", () => email?.result);
  await app.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.zerocanvasDesktop = {
      version: 1,
      signInWithBrowser: w.openBrowserSignIn,
      startEmailSignIn: w.startEmailSignIn,
      waitForEmailSignIn: w.waitForEmailSignIn,
    };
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

test("an emailed link signs in the desktop app, once", async ({ page: app, context, browser }) => {
  await ownClientIp(context);
  const browserContext = await browser.newContext();
  const web = await browserContext.newPage();
  const email = unique("desktop-link");
  await asDesktopApp(app, web);
  await app.goto("/sign-in");
  const form = app.getByRole("form", { name: "Email me a sign-in link" });
  await expect(app.locator('input[name="cf-turnstile-response"]')).toHaveValue(/.+/);
  await form.getByLabel("Email").fill(email);
  await form.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(app.getByRole("status")).toContainText("Open it on this computer");

  let link = "";
  await expect(async () => {
    const res = await context.request.get(`/api/dev/mail?to=${encodeURIComponent(email)}`);
    link = ((await res.json()) as { link: string }[]).at(-1)?.link ?? "";
    expect(link).not.toBe("");
  }).toPass();
  await web.goto(link);
  await expect(web.getByText(email)).toBeVisible();
  await expect(web.getByRole("button", { name: "Use another account" })).toHaveCount(0);
  await expect(app).toHaveURL(/\/sign-in$/);
  await web.getByRole("button", { name: "Continue to the app" }).click();
  await expect(app).toHaveURL(/\/dashboard$/);

  await web.goto(link);
  await expect(web.getByRole("heading", { name: "This link has expired" })).toBeVisible();
  await browserContext.close();
});

test("a click before the page has loaded still continues to the app", async ({ page, context }) => {
  await ownClientIp(context);
  await signInWithMock(page, unique("desktop-early"));
  await holdBackScripts(page);
  const secret = "s".repeat(43);
  const query = new URLSearchParams({
    provider: "google",
    challenge: secret,
    state: secret,
    port: "45871",
  });
  await page.goto(`/desktop-sign-in?${query}`, { waitUntil: "commit" });
  const handBack = page.waitForRequest((r) => r.url().includes(":45871/sign-in/callback?code="));
  await page.getByRole("button", { name: "Continue to the app" }).click();
  await handBack;
});

test("a broken desktop sign-in link explains what to do", async ({ page }) => {
  await page.goto("/desktop-sign-in?provider=google&port=80");
  await expect(page.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
});
