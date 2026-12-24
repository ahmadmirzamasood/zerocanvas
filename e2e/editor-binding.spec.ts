/**
 * P5-2: inspector fields bind to variables (color, spacing, radius, size, text style), and
 * editing a variable updates every bound layer on the canvas.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const frame = (page: Page, bp: string) => page.locator(`[data-frame="${bp}"]`);
const inspector = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });

/** Ctrl/Cmd+click selects the deepest layer under the pointer. */
async function selectDeep(page: Page, el: Locator) {
  const b = await el.boundingBox();
  if (!b) throw new Error("layer not visible");
  await page.keyboard.down("Control");
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await page.keyboard.up("Control");
}

async function bind(page: Page, field: string, variable: RegExp) {
  await inspector(page)
    .getByRole("button", { name: `Bind ${field} to a variable` })
    .click();
  await page.getByRole("menuitem", { name: variable }).click();
}

async function editVariable(page: Page, tab: string, name: string, field: string, value: string) {
  await page.getByRole("tab", { name: "Variables" }).click();
  const panel = page.getByTestId("variables-panel");
  await panel.getByRole("tab", { name: tab }).click();
  await panel.getByRole("button", { name: `Edit ${name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Edit ${name}` });
  await dialog.getByLabel(field).fill(value);
  await dialog.getByLabel(field).press("Tab");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
}

test("bound layers follow their variables", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Binding", templateId: "landing" });

  // A spacing variable to bind to.
  await page.getByRole("tab", { name: "Variables" }).click();
  const panel = page.getByTestId("variables-panel");
  await panel.getByRole("tab", { name: "Spacing" }).click();
  await panel.getByRole("button", { name: "New variable" }).click();
  const dialog = page.getByRole("dialog", { name: "New variable" });
  await dialog.getByLabel("Name").fill("Pad");
  await dialog.getByLabel("Desktop value").fill("40");
  await dialog.getByRole("button", { name: "Create variable" }).click();
  await expect(panel.getByRole("listitem", { name: "Pad" })).toBeVisible();

  // Both buttons: horizontal padding, radius and width bound to Pad.
  const buttons = frame(page, "desktop").locator("main a");
  await expect(buttons).toHaveCount(2);
  for (const i of [0, 1]) {
    await selectDeep(page, buttons.nth(i).locator("span"));
    await page.keyboard.press("Escape"); // up from the label to the button
    await expect(inspector(page).getByTestId("inspector-name")).toHaveText("Button");
    await bind(page, "padding horizontal", /Pad/);
    await bind(page, "radius", /Pad/);
  }
  await expect(buttons.nth(0)).toHaveCSS("padding-left", "40px");
  await expect(buttons.nth(1)).toHaveCSS("padding-right", "40px");
  await expect(buttons.nth(0)).toHaveCSS("border-top-left-radius", "40px");
  await expect(inspector(page).getByTestId("bound-variable").first()).toHaveText("Pad");

  // The hero's gap, and the heading's color bound to Accent.
  const hero = frame(page, "desktop").locator("main section").first();
  const h1 = hero.locator("h1");
  await selectDeep(page, h1);
  await bind(page, "text", /Accent/);
  await expect(h1).toHaveCSS("color", "rgb(79, 70, 229)");
  await inspector(page).getByLabel("Text resizing").getByRole("radio", { name: /Fixed/ }).click();
  await bind(page, "w", /Pad/);
  await expect(h1).toHaveCSS("width", "40px");
  await page.keyboard.press("Escape");
  await bind(page, "gap", /Pad/);
  await expect(hero).toHaveCSS("row-gap", "40px");

  // Editing the variables updates every bound layer, at every breakpoint.
  await editVariable(page, "Spacing", "Pad", "Desktop value", "56");
  await expect(buttons.nth(0)).toHaveCSS("padding-left", "56px");
  await expect(buttons.nth(1)).toHaveCSS("padding-left", "56px");
  await expect(buttons.nth(0)).toHaveCSS("border-top-left-radius", "56px");
  await expect(h1).toHaveCSS("width", "56px");
  await expect(hero).toHaveCSS("row-gap", "56px");
  await expect(frame(page, "tablet").locator("main a").first()).toHaveCSS("padding-left", "56px");
  await editVariable(page, "Colors", "Accent", "Desktop value hex", "#dc2626");
  await expect(h1).toHaveCSS("color", "rgb(220, 38, 38)");
  await expect(buttons.nth(0)).toHaveCSS("background-color", "rgb(220, 38, 38)");
  await expect(frame(page, "tablet").locator("main a").first()).toHaveCSS(
    "background-color",
    "rgb(220, 38, 38)",
  );

  // Detach keeps the value and stops following the variable.
  await page.getByRole("tab", { name: "Inspect" }).click();
  await selectDeep(page, h1);
  await inspector(page).getByRole("button", { name: "Detach text variable" }).click();
  await editVariable(page, "Colors", "Accent", "Desktop value hex", "#16a34a");
  await expect(buttons.nth(0)).toHaveCSS("background-color", "rgb(22, 163, 74)");
  await expect(h1).toHaveCSS("color", "rgb(220, 38, 38)");

  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) {
    await page.getByRole("tab", { name: "Inspect" }).click();
    await selectDeep(page, buttons.nth(0).locator("span"));
    await page.keyboard.press("Escape");
    await inspector(page).getByRole("button", { name: "Bind fill to a variable" }).click();
    await page.screenshot({ path: `${shots}/binding.png` });
  }
});

test("text follows its font variable until it is detached", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Fonts", templateId: "landing" });
  await page.getByRole("tab", { name: "Variables" }).click();
  const panel = page.getByTestId("variables-panel");
  await panel.getByRole("tab", { name: "Font" }).click();
  await panel.getByRole("button", { name: "New variable" }).click();
  const dialog = page.getByRole("dialog", { name: "New variable" });
  await dialog.getByLabel("Name").fill("Body");
  await dialog.getByLabel("Desktop value family").fill("Georgia");
  await dialog.getByLabel("Desktop value size").fill("30");
  await dialog.getByRole("button", { name: "Create variable" }).click();
  const row = panel.getByRole("listitem", { name: "Body" });
  await expect(row).toContainText("Georgia 400 · 30/1.5");

  // Bound, the heading takes every value of the variable, also the size it had itself.
  const h1 = frame(page, "desktop").locator("main h1").first();
  const text = frame(page, "desktop").locator("main p").first();
  const p = inspector(page);
  await expect(h1).toHaveCSS("font-size", "56px");
  for (const layer of [text, h1]) {
    await selectDeep(page, layer);
    await p.getByLabel("Font variable").selectOption({ label: "Body" });
    await expect(layer).toHaveCSS("font-size", "30px");
    await expect(layer).toHaveCSS("font-family", /Georgia/);
  }

  // Its fields show the variable's values and can't be changed from here.
  await expect(p.getByTestId("bound-variable").first()).toHaveText("Body");
  await expect(p.getByLabel("Font family")).toHaveValue("Georgia");
  await expect(p.getByLabel("Font weight")).toHaveValue("400");
  await expect(p.getByLabel("Font size")).toHaveValue("30");
  for (const field of ["Font family", "Font weight", "Font size", "Line height"])
    await expect(p.getByLabel(field)).toBeDisabled();
  await expect(p.getByRole("textbox", { name: "Letter spacing" })).toBeDisabled();
  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/font-bound.png` });

  // Edit variable, from the inspector: says how far it reaches, shows on the canvas while it
  // changes, and Cancel puts everything back.
  const edit = page.getByRole("dialog", { name: "Edit Body" });
  await p.getByRole("button", { name: "Edit variable Body" }).click();
  await expect(edit).toContainText("Used in 2 places");
  await edit.getByLabel("Desktop value size").fill("44");
  for (const layer of [h1, text]) await expect(layer).toHaveCSS("font-size", "44px");
  if (shots) await page.screenshot({ path: `${shots}/font-edit-variable.png` });
  await edit.getByRole("button", { name: "Cancel" }).click();
  for (const layer of [h1, text]) await expect(layer).toHaveCSS("font-size", "30px");
  await p.getByRole("button", { name: "Edit variable Body" }).click();
  await edit.getByLabel("Desktop value size").fill("40");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toBeHidden();
  for (const layer of [h1, text]) await expect(layer).toHaveCSS("font-size", "40px");
  await expect(row).toContainText("Georgia 400 · 40/1.5");

  // Detached, the heading keeps its look, and changing it touches nothing else.
  await p.getByRole("button", { name: "Detach font variable" }).click();
  await expect(p.getByLabel("Font size")).toBeEnabled();
  await expect(p.getByLabel("Font size")).toHaveValue("40");
  await expect(h1).toHaveCSS("font-size", "40px");
  await expect(h1).toHaveCSS("font-family", /Georgia/);
  await p.getByLabel("Font family").selectOption("Courier New");
  await expect(h1).toHaveCSS("font-family", /Courier New/);
  await expect(text).toHaveCSS("font-family", /Georgia/);
  await expect(row).toContainText("Georgia 400 · 40/1.5");
  if (shots) await page.screenshot({ path: `${shots}/font-detached.png` });
});

test("a text with values of its own beside its font variable can follow it again", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Mixed fonts", templateId: "landing" });
  const h1 = frame(page, "desktop").locator("main h1").first();
  const id = await h1.getAttribute("data-zc-node");
  // What the inspector used to leave behind, and what an agent can write.
  await page.evaluate((nodeId) => {
    const set = (key: string, value: unknown) => ({
      op: "setProp",
      nodeId,
      breakpoint: "desktop",
      key,
      value,
    });
    const value = { family: "Georgia", weight: 400, size: 30, lineHeight: 1.5, letterSpacing: 0 };
    (window as unknown as { __zerocanvasApply: (ops: unknown[]) => void }).__zerocanvasApply([
      {
        op: "upsertVariable",
        variable: {
          id: "body",
          type: "font",
          name: "Body",
          group: "",
          cssName: "--body",
          value: { desktop: value },
        },
      },
      set("font", { var: "body" }),
      set("fontFamily", "Courier New"),
      set("fontSize", 48),
    ]);
  }, id);
  await expect(h1).toHaveCSS("font-size", "48px");
  await selectDeep(page, h1);
  const p = inspector(page);
  // Its own values can be changed; the variable's can't.
  await expect(p.getByLabel("Font family")).toHaveValue("Courier New");
  await expect(p.getByLabel("Font family")).toBeEnabled();
  await expect(p.getByLabel("Font size")).toBeEnabled();
  await expect(p.getByLabel("Line height")).toHaveValue("1.5");
  await expect(p.getByLabel("Line height")).toBeDisabled();
  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/font-mixed.png` });

  await p.getByRole("button", { name: "Reset Family to Body" }).click();
  await expect(h1).toHaveCSS("font-family", /Georgia/);
  await expect(p.getByLabel("Font family")).toBeDisabled();
  await p.getByRole("button", { name: "Reset Size to Body" }).click();
  await expect(h1).toHaveCSS("font-size", "30px");
  // The template's heading is bold.
  await p.getByRole("button", { name: "Reset Weight to Body" }).click();
  await expect(h1).toHaveCSS("font-weight", "400");
  await expect(p.getByRole("button", { name: /^Reset .* to Body$/ })).toHaveCount(0);

  // On Tablet, detach changes Tablet and Mobile only; a reset there follows the variable again.
  await page
    .getByRole("group", { name: "Breakpoints" })
    .getByRole("button", { name: /Tablet/ })
    .click();
  await p.getByRole("button", { name: "Detach font variable" }).click();
  await p.getByLabel("Font family").selectOption("Courier New");
  await expect(frame(page, "tablet").locator("main h1").first()).toHaveCSS(
    "font-family",
    /Courier New/,
  );
  await expect(h1).toHaveCSS("font-family", /Georgia/);
  await p.getByRole("button", { name: "Reset Family to inherited" }).click();
  await expect(p.getByLabel("Font family")).toHaveValue("Georgia");
  await expect(p.getByLabel("Font family")).toBeDisabled();
});
