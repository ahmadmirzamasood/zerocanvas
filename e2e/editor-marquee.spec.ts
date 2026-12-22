/**
 * P4B-4: drag a box (marquee) to select layers, Shift+drag to add more, and Mod+A to select
 * all siblings. Run with ZEROCANVAS_SCREENSHOTS=<dir> to also save the box mid-drag.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const shots = process.env.ZEROCANVAS_SCREENSHOTS;
const frame = (page: Page, bp: string) => page.locator(`[data-frame="${bp}"]`);
const sections = (page: Page) => frame(page, "desktop").locator("main[data-zc-node] > section");
const outlines = (page: Page) => page.getByTestId("selection-outline");

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("not visible");
  return b;
}

/** Presses at `from`, drags to `to` in steps, and leaves the button down. */
async function dragTo(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
}

/** The ids of the layers the desktop frame outlines as selected. */
async function selectedIds(page: Page): Promise<string[]> {
  const rects = await outlines(page).evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }),
  );
  const nodes = await frame(page, "desktop")
    .locator("[data-zc-node]")
    .evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return {
          id: e.getAttribute("data-zc-node") ?? "",
          x: r.x,
          y: r.y,
          w: r.width,
          h: r.height,
        };
      }),
    );
  const near = (a: number, b: number) => Math.abs(a - b) < 1.5;
  return rects
    .map(
      (o) =>
        nodes.find((n) => near(n.x, o.x) && near(n.y, o.y) && near(n.w, o.w) && near(n.h, o.h))
          ?.id ?? "?",
    )
    .sort();
}

const idsOf = (l: Locator) =>
  l.evaluateAll((els) => els.map((e) => e.getAttribute("data-zc-node") ?? "").sort());

test("drag a box to select, Shift+drag to add, and Mod+A to select all", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Marquee", templateId: "landing" });
  await expect(sections(page)).toHaveCount(3);
  await page.keyboard.press("Shift+Digit1");
  const ids = await sections(page).evaluateAll((els) =>
    els.map((e) => e.getAttribute("data-zc-node") ?? ""),
  );
  const desktop = await box(frame(page, "desktop"));
  const s0 = await box(sections(page).nth(0));
  const s1 = await box(sections(page).nth(1));
  const s2 = await box(sections(page).nth(2));
  // Empty canvas just left of the Desktop frame.
  const outside = desktop.x - 12;

  // A box from empty canvas across the first two sections selects exactly those two (touch,
  // not containment: neither section is inside the box).
  await dragTo(page, { x: outside, y: s0.y + 20 }, { x: s0.x + 120, y: s1.y + 20 });
  await expect(page.getByTestId("marquee")).toBeVisible();
  // The box ends at the frame's edge: it doesn't spill onto the canvas it started on.
  const m = await box(page.getByTestId("marquee"));
  expect(m.x).toBeGreaterThanOrEqual(desktop.x - 1);
  if (shots) await page.screenshot({ path: `${shots}/marquee.png` });
  await page.mouse.up();
  await expect(page.getByTestId("marquee")).toBeHidden();
  await expect(outlines(page)).toHaveCount(2);
  expect(await selectedIds(page)).toEqual([ids[0], ids[1]].sort());

  // Shift+drag a second box over the last section: added to the selection.
  await page.keyboard.down("Shift");
  await dragTo(page, { x: outside, y: s2.y + 10 }, { x: s2.x + 60, y: s2.y + 40 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(outlines(page)).toHaveCount(3);
  expect(await selectedIds(page)).toEqual([...ids].sort());

  // A plain click on empty canvas still clears the selection.
  await page.mouse.click(outside, s0.y + 20);
  await expect(outlines(page)).toHaveCount(0);

  // Mod+A with nothing selected: the page's top-level layers.
  await page.keyboard.press("Control+a");
  await expect(outlines(page)).toHaveCount(3);
  expect(await selectedIds(page)).toEqual([...ids].sort());

  // Drill into the hero's heading: Mod+A now selects the heading and its siblings.
  await page.keyboard.press("Escape");
  const heroKids = frame(page, "desktop").locator(
    "main[data-zc-node] > section:first-child > [data-zc-node]",
  );
  const kidIds = await idsOf(heroKids);
  expect(kidIds.length).toBeGreaterThan(1);
  const heading = await box(frame(page, "desktop").locator("main section h1"));
  await page.mouse.dblclick(heading.x + heading.width / 2, heading.y + heading.height / 2);
  await expect(outlines(page)).toHaveCount(1);
  await page.keyboard.press("Control+a");
  await expect(outlines(page)).toHaveCount(kidIds.length);
  expect(await selectedIds(page)).toEqual(kidIds);

  // At the heading's depth, a box over it picks the heading, not the hero around it.
  await page.keyboard.press("Escape");
  await expect(outlines(page)).toHaveCount(1);
  await page.mouse.dblclick(heading.x + heading.width / 2, heading.y + heading.height / 2);
  await expect(outlines(page)).toHaveCount(1);
  await dragTo(
    page,
    { x: outside, y: heading.y + heading.height / 2 },
    { x: heading.x + 30, y: heading.y + heading.height / 2 + 4 },
  );
  await page.mouse.up();
  await expect(outlines(page)).toHaveCount(1);
  const h1 = await frame(page, "desktop").locator("main section h1").getAttribute("data-zc-node");
  expect(await selectedIds(page)).toEqual([h1]);
});
