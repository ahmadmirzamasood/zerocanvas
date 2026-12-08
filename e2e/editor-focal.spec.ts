/**
 * P4B-10: a cropped image's focal point. Drag the marker on the canvas or type X/Y % in the
 * inspector; it is `object-position` on the canvas (and in the generated site), per breakpoint,
 * one undo step per drag, and it only applies while the image's fit is Crop.
 */
import { expect, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

// A wide image: red on the left, blue on the right, so the crop visibly follows the point.
const WIDE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="200" height="100" fill="#dc2626"/><rect x="200" width="200" height="100" fill="#2563eb"/></svg>';

type Focal = { x: number; y: number };
type Doc = { nodes: Record<string, { style: Record<string, { focal?: Focal } | undefined> }> };
type W = { __zerocanvasApply: (ops: unknown[]) => unknown; __zerocanvasDoc: () => Doc };

const frame = (page: Page, bp: string) => page.locator(`[data-frame="${bp}"]`);
const inspect = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });
const focalOf = (page: Page, id: string, bp: string) =>
  page.evaluate(
    ([nodeId, at]) =>
      (window as unknown as W).__zerocanvasDoc().nodes[nodeId]?.style[at]?.focal ?? null,
    [id, bp] as const,
  );

test("drag the focal marker or type X/Y to choose what a crop keeps", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Focal", templateId: "landing" });

  await page.getByRole("tab", { name: "Assets" }).click();
  const assets = page.getByTestId("assets-panel");
  await assets.getByLabel("Choose images to upload").setInputFiles({
    name: "wide.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(WIDE_SVG),
  });
  await assets.getByRole("button", { name: "Insert wide.svg" }).click();
  const img = frame(page, "desktop").locator("main img").last();
  await expect(img).toBeVisible();
  const id = (await img.getAttribute("data-zc-node")) as string;
  // A square box, so the wide image is cropped left and right.
  const failure = await page.evaluate(
    ([nodeId]) =>
      (window as unknown as W).__zerocanvasApply([
        {
          op: "setProp",
          nodeId,
          breakpoint: "desktop",
          key: "width",
          value: { type: "fixed", value: 200 },
        },
        {
          op: "setProp",
          nodeId,
          breakpoint: "desktop",
          key: "height",
          value: { type: "fixed", value: 200 },
        },
      ]),
    [id] as const,
  );
  expect(failure).toBeNull();
  await expect(img).toHaveCSS("width", "200px");

  // No marker and no fields until the fit is Crop.
  const p = inspect(page);
  const marker = page.getByTestId("focal-marker");
  await expect(marker).toHaveCount(0);
  await expect(p.getByLabel("Focal point X")).toHaveCount(0);
  await p
    .getByRole("radiogroup", { name: "Image fit" })
    .getByRole("radio", { name: "Crop" })
    .click();
  await expect(p.getByLabel("Focal point X")).toHaveValue("50");
  await expect(p.getByLabel("Focal point Y")).toHaveValue("50");
  await expect(marker).toHaveAttribute("data-focal", "50,50");
  const box = await img.boundingBox();
  const m = await marker.boundingBox();
  if (!box || !m) throw new Error("not visible");
  expect(Math.abs(m.x + m.width / 2 - (box.x + box.width / 2))).toBeLessThan(2);
  expect(Math.abs(m.y + m.height / 2 - (box.y + box.height / 2))).toBeLessThan(2);

  // Drag the marker to the left part of the image: one change, at Desktop.
  await page.mouse.move(m.x + m.width / 2, m.y + m.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.2, { steps: 8 });
  await expect(marker).toHaveAttribute("data-focal", "10,20");
  await page.mouse.up();
  await expect.poll(() => focalOf(page, id, "desktop")).toEqual({ x: 10, y: 20 });
  await expect(img).toHaveCSS("object-position", "10% 20%");
  await expect(p.getByLabel("Focal point X")).toHaveValue("10");
  // Tablet inherits it.
  await expect(frame(page, "tablet").locator(`[data-zc-node="${id}"]`)).toHaveCSS(
    "object-position",
    "10% 20%",
  );
  await page.screenshot({ path: test.info().outputPath("focal-marker.png") });

  // One undo step for the drag, and redo.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => focalOf(page, id, "desktop")).toBeNull();
  await expect(img).toHaveCSS("object-position", "50% 50%");
  await expect(marker).toHaveAttribute("data-focal", "50,50");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => focalOf(page, id, "desktop")).toEqual({ x: 10, y: 20 });

  // On Tablet the X field writes an override; Desktop keeps its point.
  await page.keyboard.press("Alt+2");
  const x = p.getByLabel("Focal point X");
  await x.fill("100");
  await x.press("Enter");
  await expect.poll(() => focalOf(page, id, "tablet")).toEqual({ x: 100, y: 20 });
  expect(await focalOf(page, id, "desktop")).toEqual({ x: 10, y: 20 });
  await expect(frame(page, "tablet").locator(`[data-zc-node="${id}"]`)).toHaveCSS(
    "object-position",
    "100% 20%",
  );
  await expect(img).toHaveCSS("object-position", "10% 20%");
  await page.keyboard.press("Alt+1");

  // Another fit ignores the point: the marker and the fields go, the image is centred again.
  await p
    .getByRole("radiogroup", { name: "Image fit" })
    .getByRole("radio", { name: "Fill" })
    .click();
  await expect(marker).toHaveCount(0);
  await expect(p.getByLabel("Focal point X")).toHaveCount(0);
  await expect(img).toHaveCSS("object-position", "50% 50%");
});
