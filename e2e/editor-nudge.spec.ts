/**
 * P4B-5: arrow keys nudge an absolute layer 1 px (Shift: 10 px) at the editing breakpoint,
 * a burst of nudges is one undo step, and arrows reorder a layer in auto layout.
 */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Style = { left?: number; top?: number };
type Doc = { nodes: Record<string, { style: Record<string, Style | undefined> }> };
type W = { __zerocanvasApply: (ops: unknown[]) => unknown; __zerocanvasDoc: () => Doc };

const canvas = (page: Page, bp: string) => page.locator(`[data-frame="${bp}"]`);
const tree = (page: Page, label: string) => page.getByRole("tree", { name: `${label} layers` });

const style = (page: Page, id: string, bp: string) =>
  page.evaluate(
    ([nodeId, at]) => (window as unknown as W).__zerocanvasDoc().nodes[nodeId]?.style[at] ?? {},
    [id, bp] as const,
  );

test("arrow keys nudge a layer and one undo reverts the burst", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Nudge", templateId: "landing" });
  const h1 = (await canvas(page, "desktop")
    .locator("main section h1")
    .first()
    .getAttribute("data-zc-node")) as string;
  const failure = await page.evaluate(
    (ops) => (window as unknown as W).__zerocanvasApply(ops),
    [
      { op: "setProp", nodeId: h1, breakpoint: "desktop", key: "position", value: "absolute" },
      { op: "setProp", nodeId: h1, breakpoint: "desktop", key: "left", value: 40 },
      { op: "setProp", nodeId: h1, breakpoint: "desktop", key: "top", value: 30 },
    ],
  );
  expect(failure).toBeNull();

  await tree(page, "Desktop")
    .getByRole("button", { name: /^Launch something people love/ })
    .click();
  const heading = canvas(page, "desktop").locator(`[data-zc-node="${h1}"]`);
  const before = await heading.boundingBox();

  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => style(page, h1, "desktop")).toMatchObject({ left: 43, top: 39 });
  // The canvas follows: the heading moved right and down.
  await expect
    .poll(async () => {
      const b = await heading.boundingBox();
      return b && before ? b.x > before.x && b.y > before.y : false;
    })
    .toBe(true);

  // One undo step for the whole burst.
  await page.keyboard.press("Control+z");
  await expect.poll(() => style(page, h1, "desktop")).toMatchObject({ left: 40, top: 30 });
  // Redo replays the burst in one step too.
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(() => style(page, h1, "desktop")).toMatchObject({ left: 43, top: 39 });

  // On Tablet a nudge is an override; Desktop keeps its value.
  await page.keyboard.press("Alt+2");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => style(page, h1, "tablet")).toEqual({ left: 33 });
  expect(await style(page, h1, "desktop")).toMatchObject({ left: 43, top: 39 });
  await page.keyboard.press("Alt+1");

  // A section in the page's column moves down one place with ↓, and back with one undo.
  const order = () =>
    canvas(page, "desktop")
      .locator("main > section")
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-zc-node")));
  const sections = await order();
  await tree(page, "Desktop")
    .getByRole("button", { name: /^Features/ })
    .click();
  await page.keyboard.press("ArrowDown");
  await expect.poll(order).toEqual([sections[0], sections[2], sections[1], ...sections.slice(3)]);
  await page.keyboard.press("Control+z");
  await expect.poll(order).toEqual(sections);
});
