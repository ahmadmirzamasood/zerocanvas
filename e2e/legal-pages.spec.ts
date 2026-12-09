import { expect, test } from "@playwright/test";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

// Vercel's integration listing needs public EULA, privacy and documentation URLs.
for (const [path, heading] of [
  ["/terms", "Terms of Service"],
  ["/privacy", "Privacy Policy"],
  ["/docs/vercel", "Publishing to Vercel"],
] as const) {
  test(`${path} is public`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
    await expect(page.getByRole("link", { name: "support@zerocanvas.app" })).toBeVisible();
    if (shots)
      await page.screenshot({ path: `${shots}${path.replaceAll("/", "-")}.png`, fullPage: true });
  });
}

test("sign-up and the landing page link to the terms and privacy policy", async ({ page }) => {
  for (const path of ["/", "/sign-up"]) {
    await page.goto(path);
    await expect(page.getByRole("link", { name: "Terms", exact: true })).toHaveAttribute(
      "href",
      "/terms",
    );
    await expect(page.getByRole("link", { name: /^Privacy/ })).toHaveAttribute("href", "/privacy");
  }
});
