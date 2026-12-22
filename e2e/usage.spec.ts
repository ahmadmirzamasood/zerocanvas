import { expect, test } from "@playwright/test";
import { ownClientIp, signInWithMock, unique } from "./helpers";

// Weekly MCP usage meter against the local mock Polar (ZEROCANVAS_BILLING_MOCK=1).
const shots = process.env.ZEROCANVAS_SCREENSHOTS;
const ORIGIN = new URL(process.env.ZEROCANVAS_E2E_BASE_URL ?? "http://localhost:3000").origin;

test.beforeEach(async ({ context, page }) => {
  await ownClientIp(context);
  await signInWithMock(page, unique("usage"));
});

test("the weekly MCP meter warns at 80% and 100%, and Pro raises the allowance", async ({
  page,
  context,
}) => {
  const use = (count: number) =>
    context.request.post("/api/dev/usage", {
      data: { metric: "mcp_calls", count },
      headers: { origin: ORIGIN },
    });

  await page.goto("/settings/usage");
  await expect(page.getByTestId("meter-mcp-calls")).toContainText("0 of 150");
  await expect(page.getByTestId("meter-agent-credits")).toHaveCount(0);
  await page.goto("/dashboard");
  await expect(page.getByTestId("usage-warning")).toHaveCount(0);

  // 120 of 150 is 80%.
  expect((await use(120)).ok()).toBe(true);
  await page.reload();
  await expect(page.getByTestId("usage-warning")).toHaveAttribute("data-level", "warn");
  await expect(page.getByTestId("usage-warning")).toContainText("over 80%");
  if (shots) await page.screenshot({ path: `${shots}/usage-warning-80.png` });

  expect((await use(30)).ok()).toBe(true);
  await page.reload();
  await expect(page.getByTestId("usage-warning")).toHaveAttribute("data-level", "full");
  await expect(page.getByTestId("usage-warning")).toContainText("used all");
  await expect(page.getByTestId("usage-warning")).toContainText("Weekly counters reset on");
  await page.getByRole("link", { name: "See usage" }).click();
  await expect(page.getByTestId("meter-mcp-calls")).toHaveAttribute("data-level", "full");
  if (shots) await page.screenshot({ path: `${shots}/usage-full.png`, fullPage: true });

  // Upgrade through the mock: Pro's 50,000 calls a week clear the warning.
  const paid = await context.request.post("/api/dev/billing", {
    data: { action: "pay", product: "pro-monthly" },
    headers: { origin: ORIGIN },
  });
  expect((await paid.json()).delivered).toBe(202);
  await page.reload();
  await expect(page.getByTestId("meter-mcp-calls")).toContainText("150 of 50,000");

  // Top-ups are gone: the route no longer exists.
  const refused = await context.request.post("/api/billing/topup", {
    data: { pack: "topup-mcp" },
    headers: { origin: ORIGIN },
  });
  expect(refused.status()).toBe(404);
});
