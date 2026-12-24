/**
 * P11-31 budget: dragging in the color picker stays smooth on a 300-layer page. Chromium draws
 * its picker on the page's own main thread, so whatever the editor does for each color the
 * pointer passes over also holds up the picker's own handle.
 *
 * Milliseconds are checked on a production build only, as in `editor-code-perf.spec.ts` (`next
 * build` with NEXT_PUBLIC_ZEROCANVAS_TEST_HOOKS=1, `next start`, ZEROCANVAS_E2E_PRODUCTION=1
 * here). Every run checks how often layers are measured, which doesn't depend on the machine:
 * each measurement waits for the browser to lay the page out, and measuring all 900 elements for
 * every color was the largest part of the lag.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openNewProject } from "./helpers";

type Color = string | { var: string };
type Doc = {
  pages: { root: string }[];
  nodes: Record<string, { style: { desktop: { fill?: { color: Color } } } }>;
  variables: Record<string, { value: { desktop: unknown } }>;
};
type Win = Window & {
  __zerocanvasDoc: () => Doc;
  __zerocanvasApply: (ops: unknown[]) => unknown;
};

const COLORS = 90;
const START = "#112233";
const VARIABLE = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

/** 30 blocks × (block, heading, 4 × (card, text)) = 300 layers; returns the first card's id. */
const addLayers = (page: Page, fill: Color) =>
  page.evaluate(
    ({ fill, variable, start }) => {
      const w = window as unknown as Win;
      const root = w.__zerocanvasDoc().pages[0]?.root ?? "";
      const nodes: { id: string }[] = [];
      const add = (node: Record<string, unknown>) => {
        const id = crypto.randomUUID();
        nodes.push({ id, ...node });
        return id;
      };
      const text = (name: string, tag = "p") =>
        add({
          type: "text",
          name,
          tag,
          style: { desktop: { fontSize: 18 }, mobile: { fontSize: 16 } },
          content: [{ text: name }],
        });
      const frame = (name: string, children: string[], tag = "div", extra = {}) =>
        add({
          type: "frame",
          name,
          tag,
          style: {
            desktop: {
              display: "stack",
              direction: "column",
              gap: 16,
              width: { type: "fill" },
              ...extra,
            },
            tablet: { gap: 12 },
          },
          children,
        });
      const cards: string[] = [];
      const blocks = Array.from({ length: 30 }, (_, b) => {
        const kids = [text(`Heading ${b}`, "h2")];
        for (let c = 0; c < 4; c++) {
          const copy = text(`Copy ${b}-${c}`);
          const card = frame(`Card ${b}-${c}`, [copy], "div", {
            fill: { type: "solid", color: fill },
          });
          cards.push(card);
          kids.push(card);
        }
        return frame(`Block ${b}`, kids, "section");
      });
      const bench = frame("Bench", blocks);
      // `insertNodes` takes the parent first.
      const ordered = [nodes.find((n) => n.id === bench), ...nodes.filter((n) => n.id !== bench)];
      const failure = w.__zerocanvasApply([
        {
          op: "upsertVariable",
          variable: {
            id: variable,
            name: "Card fill",
            group: "",
            cssName: "--card-fill",
            type: "color",
            value: { desktop: start },
          },
        },
        { op: "insertNodes", parentId: root, index: 0, nodes: ordered },
      ]);
      if (failure) throw new Error(JSON.stringify(failure));
      return cards[0] ?? "";
    },
    { fill, variable: VARIABLE, start: START },
  );

const at = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * q)] ??
  Number.POSITIVE_INFINITY;

/** Passes over a new color every frame, as the browser's picker does, then closes it. */
async function drag(picker: Locator, layerId: string) {
  // The compile and the measurements after the setup are not part of the drag.
  await picker.page().waitForTimeout(1_000);
  const run = await picker.evaluate(
    async (el, { layerId, colors }) => {
      const input = el as HTMLInputElement;
      const layer = document.querySelector(`[data-frame="desktop"] [data-zc-node="${layerId}"]`);
      if (!layer) throw new Error("no layer");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
      const blocked: number[] = [];
      const frames: number[] = [];
      const delay: number[] = [];
      const sent = new Map<string, number>();
      const original = Element.prototype.getBoundingClientRect;
      let measured = 0;
      Element.prototype.getBoundingClientRect = function (this: Element) {
        measured++;
        return original.call(this);
      };
      let last = await frame();
      for (let i = 0; i < colors + 30; i++) {
        if (i < colors) {
          const start = performance.now();
          sent.set(`rgb(200, ${i * 2}, 40)`, start);
          set?.call(input, `#c8${(i * 2).toString(16).padStart(2, "0")}28`);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          blocked.push(performance.now() - start);
        }
        const now = await frame();
        if (i < colors) frames.push(now - last);
        // The canvas may measure everything once the value rests; that isn't part of the drag.
        if (i === colors) Element.prototype.getBoundingClientRect = original;
        last = now;
        const shown = getComputedStyle(layer).backgroundColor;
        const from = sent.get(shown);
        if (from !== undefined) delay.push(performance.now() - from);
        sent.delete(shown);
      }
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { blocked, frames, delay, measured: measured / colors };
    },
    { layerId, colors: COLORS },
  );
  const line = (name: string, v: number[]) =>
    `${name} p50 ${at(v, 0.5).toFixed(1)} p95 ${at(v, 0.95).toFixed(1)} ms`;
  console.log(
    `${test.info().title}: ${line("blocked", run.blocked)}; ${line("frame", run.frames)}; ` +
      `${line("shown after", run.delay)} (${run.delay.length}/${COLORS} colors); ` +
      `${run.measured.toFixed(0)} measurements a color`,
  );
  // One layer in three frames, a few times over; all 300 layers would be more than 900.
  expect(run.measured).toBeLessThan(60);
  expect(run.delay.length).toBeGreaterThan(0);
  if (process.env.ZEROCANVAS_E2E_PRODUCTION === "1") {
    expect(at(run.blocked, 0.5)).toBeLessThan(8);
    expect(at(run.frames, 0.5)).toBeLessThan(25);
    expect(at(run.delay, 0.5)).toBeLessThan(80);
  }
}

const LAST = `#c8${((COLORS - 1) * 2).toString(16)}28`;
const readDoc = (page: Page) => page.evaluate(() => (window as unknown as Win).__zerocanvasDoc());

test.beforeEach(async ({ page, context }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openNewProject(page, context, { name: "Color perf", templateId: "blank" });
});

test("a layer's color is dragged smoothly on a 300-layer page", async ({ page }) => {
  const id = await addLayers(page, START);
  await page
    .locator(`[data-layer-id="${id}"][data-layer-bp="desktop"]`)
    .getByText("Card 0-0")
    .click();
  const picker = page.getByRole("region", { name: "Fill" }).getByLabel("Fill color");
  await expect(picker).toHaveValue(START);
  await drag(picker, id);
  await expect
    .poll(async () => (await readDoc(page)).nodes[id]?.style.desktop.fill?.color)
    .toBe(LAST);
});

test("a variable's color is dragged smoothly with 120 layers using it", async ({ page }) => {
  const id = await addLayers(page, { var: VARIABLE });
  await page.getByRole("tab", { name: "Variables" }).click();
  await page.getByRole("button", { name: "Edit Card fill" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Card fill" });
  await drag(dialog.getByLabel("Desktop value color"), id);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(async () => (await readDoc(page)).variables[VARIABLE]?.value.desktop)
    .toBe(LAST);
});
