/**
 * P10-4, SECURITY "CSRF / XSS in app": every app page carries a nonce CSP (no inline scripts
 * without the nonce, no framing), every response carries the static headers, and the app's own
 * pages (sign-in with Turnstile, dashboard, editor, Preview, Code View) run with no violations.
 */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

function watchViolations(page: Page) {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|connect|frame)/i.test(m.text()))
      violations.push(m.text());
  });
  return violations;
}

test("pages carry a nonce CSP and the app runs without violations", async ({ page, context }) => {
  const violations = watchViolations(page);

  const signIn = await page.goto("/sign-in");
  const csp = signIn?.headers()["content-security-policy"] ?? "";
  expect(csp).toMatch(/script-src [^;]*'nonce-[A-Za-z0-9+/=]+'/);
  expect(csp).not.toMatch(/script-src [^;]*'unsafe-inline'/);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(signIn?.headers()["x-frame-options"]).toBe("DENY");
  expect(signIn?.headers()["x-content-type-options"]).toBe("nosniff");
  // Each page gets its own nonce.
  const again = await page.goto("/sign-in");
  expect(again?.headers()["content-security-policy"]).not.toBe(csp);
  // Injected markup can't run script: inline event handlers have no nonce.
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      "beforeend",
      `<img alt="" src="data:," onerror="window.__zcInjected = true">`,
    ),
  );
  await expect.poll(() => violations.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as { __zcInjected?: boolean }).__zcInjected)).toBe(
    undefined,
  );
  violations.length = 0;

  await openNewProject(page, context, { name: "CSP", templateId: "saas" });
  await expect(page.getByTestId("canvas-viewport")).toBeVisible();
  await page.getByRole("button", { name: "Code", exact: true }).click();
  await expect(page.getByTestId("code-view")).toBeVisible();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(
    page.frameLocator('iframe[title="Preview at Desktop"]').locator("body *").first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(violations).toEqual([]);
});

test("API responses carry the static headers", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.headers()["x-content-type-options"]).toBe("nosniff");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["referrer-policy"]).toBe("strict-origin-when-cross-origin");
});
