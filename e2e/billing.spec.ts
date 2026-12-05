import { expect, test } from "@playwright/test";
import { ownClientIp, signInWithMock, unique } from "./helpers";

// Billing against the local mock Polar (ZEROCANVAS_BILLING_MOCK=1): checkout and the portal are
// local pages, and every plan change arrives as a signed webhook at the real endpoint.
const shots = process.env.ZEROCANVAS_SCREENSHOTS;
const ORIGIN = new URL(process.env.ZEROCANVAS_E2E_BASE_URL ?? "http://localhost:3000").origin;

test.beforeEach(async ({ context, page }) => {
  await ownClientIp(context);
  await signInWithMock(page, unique("billing"));
});

test("upgrade, cancel and downgrade: only signed webhooks change the plan", async ({
  page,
  context,
}) => {
  const create = (name: string) =>
    context.request.post("/api/projects", {
      data: { name, framework: "nextjs", templateId: "blank" },
      headers: { origin: ORIGIN },
    });
  for (const name of ["One", "Two", "Three"]) expect((await create(name)).status()).toBe(201);
  expect((await create("Four")).status()).toBe(403);

  await page.goto("/settings/billing");
  await expect(page.getByTestId("current-plan")).toHaveText("Free");
  if (shots) await page.screenshot({ path: `${shots}/billing-free.png`, fullPage: true });

  // A forged webhook is refused and changes nothing (SECURITY T10).
  const forged = await context.request.post("/api/billing/webhooks/polar", {
    headers: {
      "webhook-id": "evt_forged",
      "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
      "webhook-signature": "v1,Zm9yZ2VkLXNpZ25hdHVyZQ==",
    },
    data: { type: "subscription.active", data: {} },
  });
  expect(forged.status()).toBe(403);

  // Checkout (hosted by the provider); coming back alone doesn't switch the plan.
  await expect(async () => {
    await page.getByRole("button", { name: "Upgrade monthly" }).click();
    await expect(page).toHaveURL(/\/dev\/billing\/checkout/, { timeout: 2_000 });
  }).toPass();
  // A click before the freshly compiled page hydrates does nothing in dev: retry it.
  await expect(async () => {
    await page.getByRole("button", { name: "Pay with test card" }).click();
    await expect(page).toHaveURL(/\/settings\/billing\?checkout=mock_checkout_/, {
      timeout: 2_000,
    });
  }).toPass();
  await expect(page.getByTestId("current-plan")).toHaveText("Pro");
  await expect(page.getByTestId("plan-status")).toContainText("Pro renews on");
  if (shots) await page.screenshot({ path: `${shots}/billing-pro.png`, fullPage: true });

  // Pro has no project limit.
  expect((await create("Four")).status()).toBe(201);
  expect((await create("Five")).status()).toBe(201);

  // Cancel at period end: still Pro until then.
  await page.getByRole("button", { name: "Manage billing" }).click();
  await page.getByRole("button", { name: "Cancel at period end" }).click();
  await expect(page).toHaveURL(/\/settings\/billing$/);
  await expect(page.getByTestId("plan-status")).toContainText("Pro is canceled and ends on");
  await expect(page.getByTestId("current-plan")).toHaveText("Pro");

  // The period ends: Free again, and nothing is deleted.
  await page.getByRole("button", { name: "Manage billing" }).click();
  await page.getByRole("button", { name: "End now (as if the period ended)" }).click();
  await expect(page.getByTestId("current-plan")).toHaveText("Free");

  await page.goto("/dashboard");
  const projects = page.getByRole("list", { name: "Projects" });
  await expect(projects.getByRole("listitem")).toHaveCount(5);
  await expect(page.getByTestId("project-usage")).toHaveText(
    "5 projects · the Free plan edits the newest 3",
  );
  // The two oldest are read-only; the three newest stay editable.
  for (const name of ["One", "Two"])
    await expect(projects.getByRole("listitem", { name })).toContainText("Read-only");
  for (const name of ["Three", "Four", "Five"])
    await expect(projects.getByRole("listitem", { name })).not.toContainText("Read-only");
  if (shots) await page.screenshot({ path: `${shots}/billing-downgraded.png`, fullPage: true });
  expect((await create("Six")).status()).toBe(403);

  // Opening a read-only project: viewable, and the room token is a viewer's.
  const list = (await (await context.request.get("/api/projects")).json()) as {
    projects: { id: string; name: string }[];
  };
  const one = list.projects.find((p) => p.name === "One");
  const five = list.projects.find((p) => p.name === "Five");
  if (!one || !five) throw new Error("projects missing");
  const role = async (id: string) => {
    const res = await context.request.post(`/api/projects/${id}/room-token`, {
      headers: { origin: ORIGIN },
    });
    const { token } = (await res.json()) as { token: string };
    const payload = JSON.parse(
      Buffer.from(token.split(".")[0] as string, "base64url").toString("utf8"),
    ) as { role: string };
    return payload.role;
  };
  expect(await role(one.id)).toBe("viewer");
  expect(await role(five.id)).toBe("owner");
  await page.goto(`/p/${one.id}`);
  await expect(page.getByTestId("plan-read-only")).toContainText("Read-only");
  await expect(page.getByTestId("sync-status")).toHaveText("Online");
  if (shots) await page.screenshot({ path: `${shots}/billing-read-only-editor.png` });
});

test("14-day trial: once per account, no card", async ({ page }) => {
  await page.goto("/settings/billing");
  await expect(async () => {
    await page.getByRole("button", { name: "Start 14-day free trial" }).click();
    await expect(page.getByTestId("current-plan")).toHaveText("Pro", { timeout: 2_000 });
  }).toPass();
  await expect(page.getByTestId("plan-status")).toContainText("Your Pro trial ends on");
  await page.reload();
  await expect(page.getByRole("button", { name: "Start 14-day free trial" })).toBeHidden();
  if (shots) await page.screenshot({ path: `${shots}/billing-trial.png`, fullPage: true });
  const again = await page.request.post("/api/billing/trial", {
    headers: { origin: new URL(page.url()).origin },
  });
  expect(again.status()).toBe(409);
});
