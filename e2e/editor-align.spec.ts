/**
 * P4B-2: align and distribute absolute layers from the inspector and the keyboard; each action
 * is one undo step. One absolute layer aligns to its parent; flow layers get a hint instead.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Box = { x: number; y: number; width: number; height: number };

const frame = (page: Page) => page.locator('[data-frame="desktop"]');
const panel = (page: Page) => page.getByRole("tabpanel", { name: "Inspect" });
const tree = (page: Page) => page.getByRole("tree", { name: "Desktop layers" });

async function boxes(layers: Locator[]): Promise<Box[]> {
  return Promise.all(
    layers.map(async (l) => {
      const b = await l.boundingBox();
      if (!b) throw new Error("layer not visible");
      return b;
    }),
  );
}

/** Every value within a pixel of the first (the canvas is zoomed, so offsets round). */
const same = (values: number[]) => values.every((v) => Math.abs(v - (values[0] as number)) <= 1.5);

/** Gaps between neighbours in their order before the action (overlapping layers may cross). */
const gaps = (bs: Box[], was: Box[], axis: "x" | "y") => {
  const size = axis === "x" ? "width" : "height";
  const sorted = bs
    .map((b, i) => ({ b, at: (was[i] as Box)[axis] }))
    .sort((p, q) => p.at - q.at)
    .map((o) => o.b);
  return sorted
    .slice(1)
    .map((b, i) => b[axis] - ((sorted[i] as Box)[axis] + (sorted[i] as Box)[size]));
};

const ACTIONS: { label: string; key: string; check: (bs: Box[], was: Box[]) => boolean }[] = [
  { label: "Align left", key: "Alt+a", check: (bs) => same(bs.map((b) => b.x)) },
  {
    label: "Align horizontal centers",
    key: "Alt+h",
    check: (bs) => same(bs.map((b) => b.x + b.width / 2)),
  },
  { label: "Align right", key: "Alt+d", check: (bs) => same(bs.map((b) => b.x + b.width)) },
  { label: "Align top", key: "Alt+w", check: (bs) => same(bs.map((b) => b.y)) },
  {
    label: "Align vertical centers",
    key: "Alt+v",
    check: (bs) => same(bs.map((b) => b.y + b.height / 2)),
  },
  { label: "Align bottom", key: "Alt+s", check: (bs) => same(bs.map((b) => b.y + b.height)) },
  {
    label: "Distribute horizontally",
    key: "Alt+Shift+h",
    check: (bs, was) => same(gaps(bs, was, "x")),
  },
  {
    label: "Distribute vertically",
    key: "Alt+Shift+v",
    check: (bs, was) => same(gaps(bs, was, "y")),
  },
];

test("align and distribute absolute layers, one undo step each", async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Align", templateId: "landing" });
  await expect(page.getByTestId("zoom-level")).not.toHaveText("100%");
  const hero = frame(page).locator("main > section").first();
  const h1 = hero.locator("h1");
  const p = hero.locator("p");
  const a = hero.locator("a");

  // Flow layers point at their container's layout instead.
  await tree(page)
    .getByRole("button", { name: /^Features/ })
    .click();
  await tree(page)
    .getByRole("button", { name: /^Call to action/ })
    .click({ modifiers: ["Shift"] });
  await expect(panel(page).getByText("These layers follow their container's layout")).toBeVisible();
  await page.keyboard.press("Escape");

  // Make the hero's children absolute, last first so the others don't reflow.
  const layerButtons = [
    tree(page)
      .getByRole("button", { name: /^Button/ })
      .first(),
    tree(page).getByRole("button", { name: /^One sentence on what you do/ }),
    tree(page).getByRole("button", { name: /^Launch something/ }),
  ];
  for (const [i, layer] of [a, p, h1].entries()) {
    await (layerButtons[i] as Locator).click();
    await panel(page)
      .getByRole("radiogroup", { name: "Position" })
      .getByRole("radio", { name: "Absolute" })
      .click();
    await expect(layer).toHaveCSS("position", "absolute");
  }

  // One absolute layer aligns to its parent. The hero starts centred and evenly spaced, so
  // move the link to the left and the paragraph to the bottom: then every action below moves
  // something (a no-op would leave nothing to undo).
  await (layerButtons[0] as Locator).click();
  await expect(panel(page).getByText("Align to parent")).toBeVisible();
  await panel(page).getByRole("button", { name: "Align left" }).click();
  await expect
    .poll(async () => {
      const [l, parent] = await boxes([a, hero]);
      return same([(l as Box).x, (parent as Box).x]);
    })
    .toBe(true);
  await (layerButtons[1] as Locator).click();
  await panel(page).getByRole("button", { name: "Align bottom" }).click();
  await expect
    .poll(async () => {
      const [l, parent] = await boxes([p, hero]);
      return same([(l as Box).y + (l as Box).height, (parent as Box).y + (parent as Box).height]);
    })
    .toBe(true);

  // Several absolute layers: select all three from the layers panel.
  await (layerButtons[2] as Locator).click();
  await (layerButtons[1] as Locator).click({ modifiers: ["Shift"] });
  await (layerButtons[0] as Locator).click({ modifiers: ["Shift"] });
  await expect(panel(page).getByTestId("inspector-name")).toHaveText("3 layers");
  const layers = [h1, p, a];
  const before = await boxes(layers);

  for (const [i, action] of ACTIONS.entries()) {
    // Alternate the keyboard shortcut and the inspector button.
    if (i % 2) await panel(page).getByRole("button", { name: action.label, exact: true }).click();
    else await page.keyboard.press(action.key);
    await expect
      .poll(async () => action.check(await boxes(layers), before), { message: action.label })
      .toBe(true);
    const after = await boxes(layers);
    expect(
      after.some(
        (b, j) => !same([b.x, (before[j] as Box).x]) || !same([b.y, (before[j] as Box).y]),
      ),
      `${action.label} moves a layer`,
    ).toBe(true);
    await page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(
        async () => {
          const now = await boxes(layers);
          return now.every(
            (b, j) => same([b.x, (before[j] as Box).x]) && same([b.y, (before[j] as Box).y]),
          );
        },
        { message: `undo ${action.label}` },
      )
      .toBe(true);
  }
});
