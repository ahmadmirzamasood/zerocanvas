/**
 * P4B-7: double-clicking a selected text layer edits it in place on the canvas. Enter adds a
 * line, Escape or a click outside commits one op (one undo step), Escape with nothing typed
 * changes nothing, and shortcuts wait while typing. On Tablet the edit changes the shared text.
 * In an instance the edit becomes a text override of that instance only.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Doc = {
  nodes: Record<
    string,
    {
      type: string;
      content?: { text: string }[];
      componentId?: string;
      overrides?: { nodes: Record<string, { content?: { text: string }[] }> };
    }
  >;
  components: Record<string, { root: string }>;
};
type W = { __zerocanvasDoc: () => Doc };

const frame = (page: Page, bp: string) => page.locator(`[data-frame="${bp}"]`);
const inspector = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });
const editor = (page: Page) => page.getByTestId("inline-text-editor");
const snapshot = (page: Page) => page.evaluate(() => (window as unknown as W).__zerocanvasDoc());

async function center(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("not rendered");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Ctrl+click: selects the deepest layer under the pointer. */
async function selectDeep(page: Page, l: Locator) {
  const p = await center(l);
  await page.keyboard.down("Control");
  await page.mouse.click(p.x, p.y);
  await page.keyboard.up("Control");
}

async function doubleClick(page: Page, l: Locator) {
  const p = await center(l);
  await page.mouse.dblclick(p.x, p.y);
}

test("edit a text layer in place: lines, undo, Escape cancels, shortcuts wait, Tablet", async ({
  page,
  context,
}, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Inline text", templateId: "landing" });
  await page.keyboard.press("Shift+Digit1");
  const heading = frame(page, "desktop").locator("main h1");
  const tabletHeading = frame(page, "tablet").locator("main h1");
  await expect(heading).toHaveText("Launch something people love");

  // Select the heading, then double-click it: a text field opens over it, focused.
  await selectDeep(page, heading);
  const name = await inspector(page).getByTestId("inspector-name").textContent();
  await doubleClick(page, heading);
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveValue("Launch something people love");
  // The field sits on the heading and uses its font.
  const fieldBox = await editor(page).boundingBox();
  const headingBox = await heading.boundingBox();
  expect(Math.abs((fieldBox?.x ?? 0) - (headingBox?.x ?? 0))).toBeLessThan(1);
  expect(Math.abs((fieldBox?.y ?? 0) - (headingBox?.y ?? 0))).toBeLessThan(1);
  await expect(editor(page)).toHaveCSS(
    "font-size",
    await heading.evaluate((e) => getComputedStyle(e).fontSize),
  );

  // Type two lines. The canvas draws the draft as you type; Enter adds a line.
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Ship faster");
  await page.keyboard.press("Enter");
  await page.keyboard.type("every day");
  await expect(heading).toHaveText("Ship fasterevery day");
  await expect(heading.locator("br")).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("inline-text-editing.png") });

  // Shortcuts wait: the palette (which normally opens even in fields) stays shut.
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox", { name: "Search commands" })).toHaveCount(0);
  await expect(editor(page)).toBeFocused();

  // Escape commits, and keeps the heading selected (it doesn't select the parent).
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveCount(0);
  await expect(inspector(page).getByTestId("inspector-name")).toHaveText(name ?? "");
  const id = await heading.getAttribute("data-zc-node");
  expect((await snapshot(page)).nodes[id ?? ""]?.content).toEqual([
    { text: "Ship faster\nevery day" },
  ]);
  await expect(tabletHeading).toHaveText("Ship fasterevery day");

  // Escape with nothing typed changes nothing and writes no step: the next undo is the edit.
  const before = await snapshot(page);
  await doubleClick(page, heading);
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveCount(0);
  expect(await snapshot(page)).toEqual(before);
  await page.keyboard.press("Control+z");
  await expect(heading).toHaveText("Launch something people love");
  await page.keyboard.press("Control+y");
  await expect(heading).toHaveText("Ship fasterevery day");

  // On Tablet the edit changes the shared text; a click outside commits it.
  await selectDeep(page, tabletHeading);
  await doubleClick(page, tabletHeading);
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Same everywhere");
  await selectDeep(page, frame(page, "desktop").locator("main p").first());
  await expect(editor(page)).toHaveCount(0);
  await expect(tabletHeading).toHaveText("Same everywhere");
  await expect(heading).toHaveText("Same everywhere");
  await expect(frame(page, "mobile").locator("main h1")).toHaveText("Same everywhere");
  await page.keyboard.press("Control+z");
  await expect(heading).toHaveText("Ship fasterevery day");
});

test("edit a text layer inside an instance: an override of that instance only", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Inline override", templateId: "landing" });
  await page.keyboard.press("Shift+Digit1");
  const p = inspector(page);
  const links = frame(page, "desktop").locator("main a");
  await expect(links).toHaveCount(2);

  // Make the first button a component and place a second instance of it.
  await selectDeep(page, links.first().locator("span"));
  await page.keyboard.press("Escape");
  await expect(p.getByTestId("inspector-name")).toHaveText("Button");
  await p.getByRole("button", { name: "Create component" }).click();
  await expect(p.getByText("Instance of Button").first()).toBeVisible();
  await page.getByRole("tab", { name: "Components" }).click();
  await page.getByTestId("components-panel").getByRole("button", { name: "Insert Button" }).click();
  await page.getByRole("tab", { name: "Inspect" }).click();
  await expect(links).toHaveCount(3);
  const first = links.first();
  const second = links.nth(1);
  await expect(second).toHaveText("Get started");

  // Select the second instance (an instance is one layer), double-click its label, type.
  await selectDeep(page, second.locator("span"));
  await expect(p.getByText("Instance of Button").first()).toBeVisible();
  await doubleClick(page, second.locator("span"));
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveValue("Get started");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Book a call");
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveCount(0);
  await expect(second).toHaveText("Book a call");
  await expect(first).toHaveText("Get started");

  // The text is an override on that instance; the main component's label is unchanged.
  const doc = await snapshot(page);
  const instId = (await second.getAttribute("data-zc-node")) ?? "";
  const labelId = (await second.locator("span").getAttribute("data-zc-c")) ?? "";
  expect(doc.nodes[instId]?.overrides?.nodes[labelId]?.content).toEqual([{ text: "Book a call" }]);
  expect(doc.nodes[labelId]?.content).toEqual([{ text: "Get started" }]);
  await expect(p.getByRole("button", { name: /Reset .*override/ }).first()).toBeVisible();

  // One undo step removes the override.
  await page.keyboard.press("Control+z");
  await expect(second).toHaveText("Get started");
  expect((await snapshot(page)).nodes[instId]?.overrides?.nodes).toEqual({});
});
