/**
 * P4B-3: images reach the canvas by drag and drop. An asset thumbnail dragged from the Assets
 * panel, or image files dropped from the OS, land at the insertion line in auto layout or at
 * the pointer in a Free container. Files upload first; a file over the plan's limit shows the
 * plan error and inserts nothing. Each drop is one undo step.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const SVG_BLUE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#2563eb"/></svg>';

const frame = (page: Page) => page.locator('[data-frame="desktop"]');
const layer = (page: Page) => page.getByTestId("selection-layer");
const tree = (page: Page) => page.getByRole("tree", { name: "Desktop layers" });
const inspect = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });

async function center(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("not visible");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
}

/** Drops files from "the OS" at a viewport point: a DataTransfer built in the page. */
async function dropFiles(
  page: Page,
  at: { x: number; y: number },
  files: { name: string; type: string; text?: string; bytes?: number }[],
) {
  const data = await page.evaluateHandle((fs) => {
    const dt = new DataTransfer();
    for (const f of fs)
      dt.items.add(new File([f.text ?? new Uint8Array(f.bytes ?? 0)], f.name, { type: f.type }));
    return dt;
  }, files);
  const init = { dataTransfer: data, clientX: at.x, clientY: at.y, bubbles: true };
  await layer(page).dispatchEvent("dragover", init);
  await layer(page).dispatchEvent("drop", init);
}

test("drag an asset or drop files onto flow and Free containers", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Drops", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  const hero = frame(page).locator("main > section").first();
  const features = frame(page).locator("main > section").nth(1);
  const h1 = hero.locator("h1");
  const p = hero.locator("p");

  await page.getByRole("tab", { name: "Assets" }).click();
  const assets = page.getByTestId("assets-panel");
  await assets.getByLabel("Choose images to upload").setInputFiles({
    name: "blue.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(SVG_BLUE),
  });
  const thumb = assets.getByRole("button", { name: "Insert blue.svg" });
  await expect(thumb).toBeVisible();

  // 1. Asset → flow: drag between the heading and the paragraph; the line shows first.
  const a = await center(h1);
  const b = await center(p);
  const between = { x: a.x, y: (a.box.y + a.box.height + b.box.y) / 2 };
  await thumb.hover();
  await page.mouse.down();
  await page.mouse.move(between.x, between.y, { steps: 8 });
  await expect(page.getByTestId("drop-indicator")).toBeVisible();
  await page.mouse.up();
  await expect(page.getByTestId("drop-indicator")).toHaveCount(0);
  await expect(hero.locator("h1 + img")).toHaveCount(1);
  await expect(hero.locator("img")).toHaveCSS("position", "static");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(hero.locator("img")).toHaveCount(0);

  // Make the hero Free: every child absolute (last first, so the others don't reflow).
  await page.getByRole("tab", { name: "Layers" }).click();
  for (const name of [/^Button/, /^One sentence on what you do/, /^Launch something/]) {
    await tree(page).getByRole("button", { name }).first().click();
    await inspect(page)
      .getByRole("radiogroup", { name: "Position" })
      .getByRole("radio", { name: "Absolute" })
      .click();
  }
  await expect(h1).toHaveCSS("position", "absolute");
  await page.getByRole("tab", { name: "Assets" }).click();

  // 2. Asset → Free: the image is absolute, centred on the drop point.
  const heroBox = await center(hero);
  const spot = { x: heroBox.box.x + heroBox.box.width * 0.8, y: heroBox.box.y + 40 };
  await thumb.dragTo(layer(page), {
    targetPosition: await relative(layer(page), spot),
  });
  const placed = hero.locator("img");
  await expect(placed).toHaveCSS("position", "absolute");
  const c = await center(placed);
  expect(Math.abs(c.x - spot.x)).toBeLessThan(3);
  expect(Math.abs(c.y - spot.y)).toBeLessThan(3);

  // 3. File → Free, further left (a Free hero is only as tall as its padding): uploaded
  // (sanitized), then placed at the pointer.
  const low = { x: heroBox.box.x + heroBox.box.width * 0.6, y: spot.y };
  await dropFiles(page, low, [{ name: "dropped.svg", type: "image/svg+xml", text: SVG_BLUE }]);
  await expect(hero.locator("img")).toHaveCount(2);
  const second = await center(hero.locator("img").nth(1));
  expect(Math.abs(second.x - low.x)).toBeLessThan(3);
  expect(Math.abs(second.y - low.y)).toBeLessThan(3);
  await expect(assets.getByRole("listitem", { name: "dropped.svg" })).toBeVisible();
  // The asset and the layer are one transaction: one undo removes the layer.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(hero.locator("img")).toHaveCount(1);

  // 4. File → flow: into the Features section, at its top.
  const f = await center(features.locator("h2").first());
  await dropFiles(page, { x: f.x, y: f.box.y + 2 }, [
    { name: "flow.svg", type: "image/svg+xml", text: SVG_BLUE.replace("#2563eb", "#16a34a") },
  ]);
  await expect(features.locator("img")).toHaveCount(1);
  await expect(features.locator("img")).toHaveCSS("position", "static");

  // 5. A file over the Free plan's 5 MB: the plan error, and nothing is added.
  await dropFiles(page, { x: f.x, y: f.box.y + 2 }, [
    { name: "huge.png", type: "image/png", bytes: 6 * 1024 * 1024 },
  ]);
  await expect(page.getByTestId("drop-error")).toContainText("Nothing was added. huge.png:");
  await expect(page.getByTestId("drop-error")).toContainText("5 MB");
  await expect(features.locator("img")).toHaveCount(1);
  await expect(assets.getByRole("listitem", { name: "huge.png" })).toHaveCount(0);
  // The meter counts stored files by content: blue.svg (dropped.svg is the same bytes) and
  // the green flow.svg.
  await expect(assets.getByTestId("storage-meter")).toContainText("2 of 100 files");

  const shots = process.env.ZC_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/asset-drop.png` });
});

/** A viewport point as a position inside `l` (for `dragTo`). */
async function relative(l: Locator, p: { x: number; y: number }) {
  const b = await l.boundingBox();
  if (!b) throw new Error("not visible");
  return { x: p.x - b.x, y: p.y - b.y };
}
