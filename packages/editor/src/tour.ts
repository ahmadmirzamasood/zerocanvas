/**
 * The editor tour (P10-6): a few steps that each point at one area of the editor. Targets are
 * `data-tour` attributes, so the tour doesn't depend on class names or layout. Whether the tour
 * was finished or skipped is kept in this browser only; it isn't worth an account setting.
 */

export type TourStep = {
  /** The `data-tour` value of the element this step points at. */
  target: string;
  title: string;
  body: string;
};

export const TOUR_STEPS: readonly TourStep[] = [
  {
    target: "canvas",
    title: "This is your canvas",
    body: "Your pages are laid out here at every breakpoint. Click a layer to select it. Scroll to pan; hold Ctrl (⌘ on a Mac) while scrolling, or pinch, to zoom.",
  },
  {
    target: "insert",
    title: "Add layers",
    body: "Insert stacks, grids, text, images, buttons, icons and embeds. Hover a tool to see its shortcut.",
  },
  {
    target: "left-panel",
    title: "Layers, pages and more",
    body: "See every layer of the page, manage pages, reuse components, keep colors and sizes as variables, and upload images.",
  },
  {
    target: "right-panel",
    title: "Style the selection",
    body: "Inspect changes the selected layer's layout, size, text and colors. Beside it: the agent, version history and comments.",
  },
  {
    target: "views",
    title: "Design and code",
    body: "Switch to Code to read the Next.js or Astro project ZeroCanvas writes from your design, and pick the breakpoint you are editing.",
  },
  {
    target: "ship",
    title: "Preview and publish",
    body: "Try the site on Desktop, Tablet and Mobile, share a link for review, and publish when it's ready. Press Ctrl+K (⌘K on a Mac) to find any command.",
  },
];

export const TOUR_STORAGE_KEY = "zerocanvas.tour";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** True once the tour was finished or skipped in this browser. */
export function tourSeen(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(TOUR_STORAGE_KEY) === "seen";
  } catch {
    // Storage can be blocked (privacy settings); then the tour is just offered again.
    return false;
  }
}

export function markTourSeen(storage: StorageLike | null | undefined): void {
  try {
    storage?.setItem(TOUR_STORAGE_KEY, "seen");
  } catch {
    // See tourSeen.
  }
}

export type CardPlacement = { top: number; left: number };

/**
 * Where the step card goes: beside the target where it fits (right, then left, below, above;
 * below and above first for a target shorter than the card), else over it, always inside the viewport with a margin.
 */
export function placeCard(
  target: { top: number; left: number; width: number; height: number } | null,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 12,
): CardPlacement {
  const margin = 8;
  const clamp = (v: number, size: number, max: number) =>
    Math.max(margin, Math.min(v, max - size - margin));
  if (!target)
    return {
      top: clamp((viewport.height - card.height) / 2, card.height, viewport.height),
      left: clamp((viewport.width - card.width) / 2, card.width, viewport.width),
    };
  const right = target.left + target.width + gap;
  const left = target.left - gap - card.width;
  const below = target.top + target.height + gap;
  const above = target.top - gap - card.height;
  const midY = clamp(target.top + (target.height - card.height) / 2, card.height, viewport.height);
  const midX = clamp(target.left + (target.width - card.width) / 2, card.width, viewport.width);
  const options: Array<[boolean, CardPlacement]> = [
    [right + card.width + margin <= viewport.width, { top: midY, left: right }],
    [left >= margin, { top: midY, left }],
    [below + card.height + margin <= viewport.height, { top: below, left: midX }],
    [above >= margin, { top: above, left: midX }],
  ];
  // A short target (a toolbar, a row of buttons) reads best with the card under it.
  if (target.height < card.height) options.unshift(...options.splice(2, 2));
  const fit = options.find(([fits]) => fits);
  if (fit) return fit[1];
  // A target as big as the screen (the canvas): the card sits inside it, near the top, clear
  // of the Insert toolbar at the canvas's bottom.
  return { top: clamp(target.top + gap * 2, card.height, viewport.height), left: midX };
}
