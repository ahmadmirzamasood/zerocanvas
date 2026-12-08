/**
 * P4B-8: dragging an absolute layer snaps its gap to a neighbour to a gap its siblings already
 * use, draws spacing markers while dragging, and the drag is one undo step. Run with
 * ZEROCANVAS_SCREENSHOTS=<dir> to also save the markers mid-drag.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type W = { __zerocanvasApply: (ops: unknown[]) => unknown };

const shots = process.env.ZEROCANVAS_SCREENSHOTS;
const frame = (page: Page) => page.locator('[data-frame="desktop"]');
const tree = (page: Page) => page.getByRole("tree", { name: "Desktop layers" });
const markers = (page: Page) => page.getByTestId("spacing-marker");

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("not visible");
  return b;
}

const setProp = (nodeId: string, key: string, value: unknown) => ({
  op: "setProp",
  nodeId,
  breakpoint: "desktop",
  key,
  value,
});

test("equal-spacing snapping draws markers and is one undo step", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Spacing", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  const hero = frame(page).locator("main > section").first();
  const h1 = hero.locator("h1");
  const p = hero.locator("p");
  const a = hero.locator("a");
  const id = async (l: Locator) => (await l.getAttribute("data-zc-node")) as string;

  // Lay the hero's heading, paragraph and button out in a row of absolute layers: heading to
  // paragraph is 40 px, and the button starts far to the right. The hero gets a fixed height,
  // or it would collapse to its padding around absolute children.
  const ops = [
    setProp(await id(hero), "height", { type: "fixed", value: 400 }),
    ...[
      [await id(h1), 100, 300],
      [await id(p), 440, 300],
      [await id(a), 960, 140],
    ].flatMap(([nodeId, left, width]) => [
      setProp(nodeId as string, "position", "absolute"),
      setProp(nodeId as string, "left", left),
      setProp(nodeId as string, "top", 120),
      setProp(nodeId as string, "width", { type: "fixed", value: width }),
    ]),
  ];
  expect(await page.evaluate((o) => (window as unknown as W).__zerocanvasApply(o), ops)).toBeNull();
  await expect(a).toHaveCSS("position", "absolute");

  // Zoom in around the hero so the markers are easy to see.
  const h = await box(hero);
  await page.mouse.move(h.x + h.width / 2, h.y + 60);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -400);
  await page.keyboard.up("Control");
  await expect(page.getByTestId("zoom-level")).not.toHaveText(/^(3\d|2\d)%$/);
  // Pan right so the whole row clears the layers panel.
  const zoomed = await box(hero);
  await page.mouse.wheel(Math.min(0, zoomed.x + 100 * (zoomed.width / 1200) - 320), 0);
  await expect.poll(async () => (await box(h1)).x).toBeGreaterThan(300);

  // Select the button and drag it left to 2 px (on screen) short of 40 px after the
  // paragraph: it snaps to that gap and both equal gaps are marked.
  await tree(page)
    .getByRole("button", { name: /^Button/ })
    .first()
    .click();
  const head = await box(h1);
  const para = await box(p);
  const was = await box(a);
  const gap = para.x - (head.x + head.width);
  const grab = { x: was.x + was.width / 2, y: was.y + was.height / 2 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x - 5, grab.y, { steps: 2 });
  await page.mouse.move(grab.x + (para.x + para.width + gap + 2 - was.x), grab.y, { steps: 10 });
  await expect(markers(page)).toHaveCount(2);
  expect(
    await markers(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-gap"))),
  ).toEqual(["40", "40"]);
  await expect(page.getByTestId("spacing-label").first()).toHaveText("40");
  if (shots) await page.screenshot({ path: `${shots}/spacing.png` });
  await page.mouse.up();
  await expect(markers(page)).toHaveCount(0);

  // The button now sits exactly one gap after the paragraph.
  await expect
    .poll(async () => Math.abs((await box(a)).x - (para.x + para.width) - gap))
    .toBeLessThan(1);

  // The drag was one transaction: one undo puts the button back.
  await page.keyboard.press("Control+z");
  await expect.poll(async () => Math.abs((await box(a)).x - was.x)).toBeLessThan(1);
});
