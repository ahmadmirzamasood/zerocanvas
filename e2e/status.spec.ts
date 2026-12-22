import { expect, test } from "@playwright/test";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;

test("the public status page and API report each part without signing in", async ({
  page,
  request,
}) => {
  const res = await request.get("/api/status");
  expect([200, 503]).toContain(res.status());
  expect(res.headers()["cache-control"]).toBe("no-store");
  const report = (await res.json()) as {
    ok: boolean;
    components: { id: string; status: string }[];
  };
  const by = Object.fromEntries(report.components.map((c) => [c.id, c.status]));
  expect(by.database).toBe("up");
  expect(by.config).toBe("up");
  expect(by.files).toBe("up");
  expect(by.realtime).toBe("up");
  expect(res.status()).toBe(report.ok ? 200 : 503);

  await page.goto("/status");
  await expect(page.getByTestId("status-database")).toContainText("Working");
  await expect(page.getByTestId("status-realtime")).toContainText("Working");
  await expect(page.getByTestId("status-summary")).toHaveText(
    report.ok ? "All systems working" : "Some parts are not responding",
  );
  if (shots) await page.screenshot({ path: `${shots}/status.png` });
});
