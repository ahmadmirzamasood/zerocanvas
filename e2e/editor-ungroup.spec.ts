/**
 * P4B-6: Ungroup (Mod+Shift+G) replaces a stack with its children at its own index. A plain
 * stack ungroups at once; one with styling of its own asks first. Each is one undo step, and
 * undo puts the stack back exactly.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Doc = {
  pages: { root: string }[];
  nodes: Record<string, { name: string; children?: string[] }>;
};
type W = { __zerocanvasApply: (ops: unknown[]) => unknown; __zerocanvasDoc: () => Doc };

const sections = (page: Page) => page.locator('[data-frame="desktop"] main > section');
const box = async (l: Locator) => {
  const b = await l.boundingBox();
  if (!b) throw new Error("not rendered");
  return b;
};
const snapshot = (page: Page) => page.evaluate(() => (window as unknown as W).__zerocanvasDoc());
const rootKids = async (page: Page) => {
  const doc = await snapshot(page);
  return doc.nodes[doc.pages[0]?.root as string]?.children ?? [];
};

test("ungroup a stack, and a styled section after a warning; undo restores each", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Ungroup", templateId: "landing" });
  await page.keyboard.press("Shift+Digit1");
  const original = await rootKids(page);

  // Group two sections into a plain stack, then ungroup it: no warning, back in place.
  const s1 = await box(sections(page).nth(1));
  const s2 = await box(sections(page).nth(2));
  await page.mouse.click(s1.x + 10, s1.y + 10);
  await page.keyboard.down("Shift");
  await page.mouse.click(s2.x + 10, s2.y + 10);
  await page.keyboard.up("Shift");
  await page.keyboard.press("Control+g");
  await expect(sections(page)).toHaveCount(1);
  await expect(page.getByTestId("inspector-name")).toHaveText("Stack");
  const grouped = await snapshot(page);
  const stackId = (await rootKids(page))[1] as string;

  await page.keyboard.press("Control+Shift+g");
  await expect(page.getByTestId("ungroup-dialog")).toHaveCount(0);
  await expect(sections(page)).toHaveCount(3);
  // The children are selected, in their old order.
  await expect(page.getByTestId("selection-outline")).toHaveCount(2);
  expect(await rootKids(page)).toEqual(original);

  // One undo brings the same stack back (same id, same children).
  await page.keyboard.press("Control+z");
  await expect(sections(page)).toHaveCount(1);
  expect(await snapshot(page)).toEqual(grouped);
  expect((await rootKids(page))[1]).toBe(stackId);
  await page.keyboard.press("Control+z");
  await expect(sections(page)).toHaveCount(3);

  // A section with a fill and a Tablet override: Ungroup warns before removing it.
  const hero = original[0] as string;
  const failure = await page.evaluate(
    (ops) => (window as unknown as W).__zerocanvasApply(ops),
    [
      {
        op: "setProp",
        nodeId: hero,
        breakpoint: "desktop",
        key: "fill",
        value: { type: "solid", color: "#fff4e0" },
      },
      { op: "setProp", nodeId: hero, breakpoint: "tablet", key: "gap", value: 8 },
    ],
  );
  expect(failure).toBeNull();
  const styled = await snapshot(page);
  const heroKids = styled.nodes[hero]?.children ?? [];
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const h = await box(sections(page).first());
  await page.mouse.click(h.x + 6, h.y + 6);
  await expect(page.getByTestId("inspector-name")).toHaveText(styled.nodes[hero]?.name ?? "");

  await page.keyboard.press("Control+Shift+g");
  const dialog = page.getByTestId("ungroup-dialog");
  await expect(dialog).toBeVisible();
  // The landing hero already has padding of its own.
  await expect(dialog.getByRole("listitem")).toHaveText([
    "Its fill",
    "Its padding",
    "Its Tablet or Mobile overrides and hidden settings",
  ]);
  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) {
    // After the open animation, so the picture shows the dialog as people see it.
    await expect(dialog).toHaveCSS("opacity", "1");
    await page.screenshot({ path: `${shots}/ungroup-warning.png` });
  }

  // Cancel changes nothing.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await snapshot(page)).toEqual(styled);

  // Confirmed: the hero's children take its place.
  await page.keyboard.press("Control+Shift+g");
  await dialog.getByRole("button", { name: "Ungroup" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(sections(page)).toHaveCount(2);
  expect(await rootKids(page)).toEqual([...heroKids, ...original.slice(1)]);

  // Undo restores the section exactly: id, fill, override and children's order.
  await page.keyboard.press("Control+z");
  await expect(sections(page)).toHaveCount(3);
  expect(await snapshot(page)).toEqual(styled);
});
