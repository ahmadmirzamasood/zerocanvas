/**
 * P11-30: the canvas shows a value while it changes (typing, dragging a field's prefix, dragging
 * a resize handle), and the document changes once, when the edit is finished.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Doc = {
  pages: { root: string }[];
  nodes: Record<string, { children?: string[]; style: { desktop: Record<string, unknown> } }>;
};

const panel = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });
const readDoc = (page: Page) =>
  page.evaluate(() => (window as unknown as { __zerocanvasDoc: () => Doc }).__zerocanvasDoc());

/** The saved desktop style of a layer (not what the canvas is showing). */
const saved = async (page: Page, id: string) => (await readDoc(page)).nodes[id]?.style.desktop;

async function insertStack(page: Page) {
  const before = await readDoc(page);
  const root = before.pages[0]?.root ?? "";
  const known = new Set(before.nodes[root]?.children);
  await page.locator("body").focus();
  await page.keyboard.press("Escape");
  await page
    .getByRole("toolbar", { name: "Insert" })
    .getByRole("button", { name: "Insert Stack" })
    .click();
  let id = "";
  await expect(async () => {
    const after = await readDoc(page);
    id = after.nodes[root]?.children?.find((c) => !known.has(c)) ?? "";
    expect(id).not.toBe("");
  }).toPass();
  const layer = page.locator(`[data-frame="desktop"] [data-zc-node="${id}"]`);
  await expect(layer).toBeVisible();
  return { id, layer };
}

const layoutWidth = (el: Locator) => el.evaluate((e) => (e as HTMLElement).offsetWidth);

/** Presses on the drag handle inside a number field and moves it, without letting go. */
async function dragPrefix(page: Page, field: Locator, dx: number) {
  const b = await field.boundingBox();
  if (!b) throw new Error("field not visible");
  const at = { x: b.x + 8, y: b.y + b.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + dx / 2, at.y);
  await page.mouse.move(at.x + dx, at.y);
}

test("inspector values show on the canvas while they change and save once", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live values", templateId: "blank" });
  const p = panel(page);
  const { id, layer } = await insertStack(page);
  const radius = p.getByLabel("Radius", { exact: true });
  const undo = page.getByRole("button", { name: "Undo" });
  const original = await saved(page, id);

  // Typing shows on the canvas before Enter; Escape puts the old value back.
  await radius.fill("24");
  await expect(layer).toHaveCSS("border-top-left-radius", "24px");
  expect(await saved(page, id)).toEqual(original);
  await radius.press("Escape");
  await expect(layer).toHaveCSS("border-top-left-radius", "0px");
  await expect(radius).toHaveValue("0");
  await radius.blur();
  expect(await saved(page, id)).toEqual(original);

  // Dragging the field's prefix: live on the canvas, one change when released.
  await dragPrefix(page, radius, 40);
  await expect(layer).toHaveCSS("border-top-left-radius", "20px");
  expect(await saved(page, id)).toEqual(original);
  await page.mouse.up();
  await expect.poll(async () => (await saved(page, id))?.radius).toBe(20);
  await expect(layer).toHaveCSS("border-top-left-radius", "20px");
  await undo.click();
  await expect(layer).toHaveCSS("border-top-left-radius", "0px");
  expect(await saved(page, id)).toEqual(original);

  // A value typed one key at a time follows each key.
  const width = p.getByLabel("W", { exact: true });
  await width.selectText();
  await page.keyboard.type("64");
  await expect.poll(() => layoutWidth(layer)).toBe(64);
  await page.keyboard.type("0");
  await expect.poll(() => layoutWidth(layer)).toBe(640);
  await expect(width).toHaveValue("640");
  expect(await saved(page, id)).toEqual(original);
  await width.press("Enter");
  await expect
    .poll(async () => (await saved(page, id))?.width)
    .toEqual({ type: "fixed", value: 640 });
  await undo.click();
  await expect(p.getByLabel("Width sizing")).toHaveValue("fill");
});

test("the size the canvas measures doesn't replace what is being typed", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live limits", templateId: "blank" });
  const p = panel(page);
  const { id, layer } = await insertStack(page);
  const width = p.getByLabel("W", { exact: true });
  await p.getByLabel("Min width").fill("300");
  await p.getByLabel("Min width").press("Enter");
  await expect.poll(async () => (await saved(page, id))?.minWidth).toBe(300);

  // Pressing on an empty field's prefix without moving sideways sets nothing.
  const max = await p.getByLabel("Max width").boundingBox();
  if (!max) throw new Error("field not visible");
  await page.mouse.move(max.x + 8, max.y + max.height / 2);
  await page.mouse.down();
  await page.mouse.move(max.x + 8, max.y + max.height / 2 + 3);
  await page.mouse.up();
  await expect(p.getByLabel("Max width")).toHaveValue("");
  expect((await saved(page, id))?.maxWidth).toBeUndefined();

  // The layer can't go below its limit, so W (a measured size for a Fill layer) reads 300.
  await width.selectText();
  await page.keyboard.type("5");
  await expect.poll(() => layoutWidth(layer)).toBe(300);
  await expect(width).toHaveValue("5");
  await page.keyboard.type("00");
  await expect.poll(() => layoutWidth(layer)).toBe(500);
  await width.press("Enter");
  await expect
    .poll(async () => (await saved(page, id))?.width)
    .toEqual({ type: "fixed", value: 500 });
});

test("a value typed before clicking another layer is kept", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live click away", templateId: "blank" });
  const p = panel(page);
  const first = await insertStack(page);
  const second = await insertStack(page);
  await p.getByLabel("Radius", { exact: true }).fill("16");
  await expect(second.layer).toHaveCSS("border-top-left-radius", "16px");
  const b = await first.layer.boundingBox();
  if (!b) throw new Error("layer not visible");
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect.poll(async () => (await saved(page, second.id))?.radius).toBe(16);
  expect((await saved(page, first.id))?.radius).toBeUndefined();
  await expect(second.layer).toHaveCSS("border-top-left-radius", "16px");
  await expect(p.getByLabel("Radius", { exact: true })).toHaveValue("0");
});

test("dragging a resize handle resizes the layer itself and saves once", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live resize", templateId: "blank" });
  const { id, layer } = await insertStack(page);
  const original = await saved(page, id);
  const start = await layoutWidth(layer);
  const handle = page.locator('[data-handle="e"]');
  const b = await handle.boundingBox();
  if (!b) throw new Error("no handle");
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x - 40, at.y);
  await page.mouse.move(at.x - 100, at.y);
  await expect.poll(() => layoutWidth(layer)).toBeLessThan(start - 100);
  expect(await saved(page, id)).toEqual(original);

  // The outline is drawn around the layer as it looks now.
  const outline = page.getByTestId("selection-outline");
  await expect(async () => {
    const [o, l] = await Promise.all([outline.boundingBox(), layer.boundingBox()]);
    expect(Math.abs((o?.width ?? 0) - (l?.width ?? -99))).toBeLessThan(1.5);
  }).toPass();
  const shown = await layoutWidth(layer);
  await page.mouse.up();
  await expect
    .poll(async () => (await saved(page, id))?.width)
    .toEqual({ type: "fixed", value: shown });
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => layoutWidth(layer)).toBe(start);
  expect(await saved(page, id)).toEqual(original);
});

/** What the native color picker does: `input` for each color passed over, `change` when it closes. */
const pick = (picker: Locator, color: string) =>
  picker.evaluate((el, value) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, color);
const closePicker = (picker: Locator) =>
  picker.evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));

test("the color picker shows each color it passes over and saves the last one once", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live color", templateId: "blank" });
  const p = panel(page);
  const first = await insertStack(page);
  const { id, layer } = await insertStack(page);
  const fill = p.getByRole("region", { name: "Fill" });
  await fill.getByRole("radio", { name: "Solid" }).click();
  const hex = fill.getByLabel("Fill hex");
  await hex.fill("#112233");
  await hex.press("Enter");
  await expect.poll(async () => (await saved(page, id))?.fill).toMatchObject({ color: "#112233" });
  const original = await saved(page, id);
  const picker = fill.getByLabel("Fill color");

  for (const [color, rgb] of [
    ["#ff0000", "rgb(255, 0, 0)"],
    ["#00ff00", "rgb(0, 255, 0)"],
    ["#0000ff", "rgb(0, 0, 255)"],
  ] as const) {
    await pick(picker, color);
    await expect(layer).toHaveCSS("background-color", rgb);
    await expect(hex).toHaveValue(color);
    await expect(picker).toHaveValue(color);
    expect(await saved(page, id)).toEqual(original);
  }
  await closePicker(picker);
  await expect.poll(async () => (await saved(page, id))?.fill).toMatchObject({ color: "#0000ff" });

  // One undo step, back to the color before the picker was opened.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(layer).toHaveCSS("background-color", "rgb(17, 34, 51)");
  expect(await saved(page, id)).toEqual(original);

  // Back on the color it started with: nothing to save.
  await pick(picker, "#ff0000");
  await expect(layer).toHaveCSS("background-color", "rgb(255, 0, 0)");
  await pick(picker, "#112233");
  await closePicker(picker);
  await expect(layer).toHaveCSS("background-color", "rgb(17, 34, 51)");
  expect(await saved(page, id)).toEqual(original);
  await expect(page.getByRole("button", { name: "Redo" })).toBeEnabled();

  // Closing the picker by clicking another layer keeps the color, on the layer it was for.
  await picker.focus();
  await pick(picker, "#ff00ff");
  const closing = await picker.elementHandle();
  const b = await first.layer.boundingBox();
  if (!b) throw new Error("layer not visible");
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await closing?.evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
  await expect.poll(async () => (await saved(page, id))?.fill).toMatchObject({ color: "#ff00ff" });
  expect((await saved(page, first.id))?.fill).toBeUndefined();
});

test("animation settings play on the canvas with each new value", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live animation", templateId: "blank" });
  const p = panel(page);
  const { id, layer } = await insertStack(page);
  type Saved = { animation?: { duration: number; from: Record<string, number> } };
  const animation = async () => ((await readDoc(page)).nodes[id] as Saved | undefined)?.animation;
  /** The animation running on the layer: how long it takes and where it starts. */
  const running = () =>
    layer.evaluate((el) => {
      const a = el.getAnimations()[0];
      const t = a?.effect?.getComputedTiming();
      const css = getComputedStyle(el);
      return a ? { duration: t?.duration, y: css.getPropertyValue("--zc-y").trim() } : null;
    });
  const idle = () => expect.poll(running, { timeout: 8_000 }).toBeNull();
  const section = p.getByRole("region", { name: "Animation" });

  // Adding one shows what was added.
  await section.getByRole("button", { name: "Add animation" }).click();
  await expect.poll(running).toMatchObject({ y: "24px" });
  await idle();

  // A value being typed plays, and isn't saved; Escape goes back and plays nothing.
  const duration = section.getByLabel("Animation duration");
  const before = await animation();
  await duration.fill("1500");
  await expect.poll(running).toMatchObject({ duration: 1500 });
  expect(await animation()).toEqual(before);
  await duration.press("Escape");
  await expect(duration).toHaveValue(String(before?.duration));
  await idle();
  expect(await animation()).toEqual(before);

  // Finishing the edit doesn't start it a second time.
  const y = section.getByLabel("From move y");
  await y.fill("80");
  await expect.poll(running).toMatchObject({ y: "80px" });
  await idle();
  await y.press("Enter");
  await expect.poll(async () => (await animation())?.from.y).toBe(80);
  await page.waitForTimeout(400);
  expect(await running()).toBeNull();

  // A choice plays once it is made. Undo changes the setting and plays nothing.
  await section.getByLabel("Animation preset").selectOption("slide-in-left");
  await expect.poll(running).not.toBeNull();
  await idle();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await animation())?.from.y).toBe(80);
  await page.waitForTimeout(400);
  expect(await running()).toBeNull();
});

test("a variable's value shows on the canvas while it is edited", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Live variable", templateId: "landing" });
  type Vars = { variables: Record<string, { value: { desktop: unknown } }> };
  const accent = async () =>
    ((await readDoc(page)) as unknown as Vars).variables.accent?.value.desktop;
  const button = page.locator('[data-frame="desktop"] [data-zc-frame] a').first();
  const original = "rgb(79, 70, 229)";
  await expect(button).toHaveCSS("background-color", original);
  const before = await accent();
  await page.getByRole("tab", { name: "Variables" }).click();
  await page.getByRole("button", { name: "Edit Accent" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Accent" });
  const hex = dialog.getByLabel("Desktop value hex");

  // Typed or picked, it shows at once; Cancel puts the canvas back and saves nothing.
  await hex.fill("#16a34a");
  await expect(button).toHaveCSS("background-color", "rgb(22, 163, 74)");
  await expect(dialog.getByTestId("generated-code")).toContainText("#16a34a");
  await expect(dialog.getByLabel("Desktop value color")).toHaveValue("#16a34a");
  await pick(dialog.getByLabel("Desktop value color"), "#dc2626");
  await expect(button).toHaveCSS("background-color", "rgb(220, 38, 38)");
  await closePicker(dialog.getByLabel("Desktop value color"));
  await expect(button).toHaveCSS("background-color", "rgb(220, 38, 38)");
  expect(await accent()).toEqual(before);

  // The canvas can be seen: the dialog keeps to the left and doesn't dim it.
  const [d, c] = await Promise.all([
    dialog.boundingBox(),
    page.getByLabel("Canvas", { exact: true }).boundingBox(),
  ]);
  expect((d?.x ?? 0) + (d?.width ?? 0)).toBeLessThan((c?.x ?? 0) + (c?.width ?? 0) / 2);
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(button).toHaveCSS("background-color", original);
  expect(await accent()).toEqual(before);

  // Saving is one undo step.
  await page.getByRole("button", { name: "Edit Accent" }).click();
  await hex.fill("#16a34a");
  await expect(button).toHaveCSS("background-color", "rgb(22, 163, 74)");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect.poll(accent).toBe("#16a34a");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(button).toHaveCSS("background-color", original);
  expect(await accent()).toEqual(before);
});
