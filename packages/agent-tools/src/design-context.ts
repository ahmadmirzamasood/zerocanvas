/**
 * `get_design_context` (P7-9): one call that orients an external agent before it designs. It
 * stitches the other read tools' formats together under a fixed character budget, so a big
 * project can't flood the agent's context: each list keeps a share of the budget and the page
 * outline gets what's left, ending with a "… N more" note that says how to read the rest.
 */
import { idSchema } from "@zerocanvas/model";
import { z } from "zod";
import { clip, nodeOrFail, pageOrFail } from "./doc.ts";
import { printJsx } from "./jsx.ts";
import { fmtBreakpoints, fmtComponents, fmtPage, fmtVar } from "./read-tools.ts";
import { defineTool } from "./tool.ts";

/** The whole result stays within this, whatever the project's size. */
export const DESIGN_CONTEXT_MAX_CHARS = 8_000;
const LINE_MAX = 160;
const OUTLINE_DEPTH = 3;
/** Shares of the budget for the lists; the outline gets the rest. */
const PAGES_BUDGET = 1_200;
const VARIABLES_BUDGET = 1_800;
const COMPONENTS_BUDGET = 1_200;

/** Keeps whole lines while they fit in `budget`, then says how many were left out. */
function fitLines(lines: string[], budget: number, more: (n: number) => string): string[] {
  const out: string[] = [];
  let used = 0;
  for (const [i, raw] of lines.entries()) {
    const line = clip(raw, LINE_MAX);
    const left = lines.length - i - 1;
    // Keep room for the note unless this is the last line.
    const reserve = left > 0 ? more(left).length + 1 : 0;
    if (used + line.length + 1 + reserve > budget) {
      out.push(more(lines.length - i));
      return out;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

const section = (title: string, lines: string[], empty: string) =>
  lines.length ? [`${title}:`, ...lines.map((l) => `  ${l}`)] : [`${title}: ${empty}`];

export const getDesignContextTool = defineTool({
  name: "get_design_context",
  description:
    "Start here: the project's name and framework, breakpoints, pages, variables, components, " +
    "the number of open comment threads and a short outline of one page, in one call. " +
    'Example: {} for the first page, or {"pageId":"pricing"}.',
  kind: "read",
  input: z.strictObject({
    pageId: idSchema.optional().describe("Page to outline. Default: the first page"),
  }),
  async run(ctx, input) {
    const { doc } = ctx;
    const page = pageOrFail(doc, input.pageId);
    nodeOrFail(doc, page.root);

    const head = [
      ctx.projectName === undefined
        ? `framework: ${doc.framework}`
        : `project: ${JSON.stringify(clip(ctx.projectName, 200))} (${doc.framework})`,
      `breakpoints: ${fmtBreakpoints(doc)}`,
    ];
    const vars = Object.values(doc.variables);
    const comps = fmtComponents(doc);
    const lists = [
      ...section(
        `pages (${doc.pages.length})`,
        fitLines(doc.pages.map(fmtPage), PAGES_BUDGET, (n) => `… ${n} more (use list_pages)`),
        "none",
      ),
      ...section(
        `variables (${vars.length})`,
        fitLines(vars.map(fmtVar), VARIABLES_BUDGET, (n) => `… ${n} more (use get_variables)`),
        "none yet",
      ),
      ...section(
        `components (${comps.length})`,
        fitLines(comps, COMPONENTS_BUDGET, (n) => `… ${n} more (use get_components)`),
        "none yet",
      ),
    ];
    const threads = ctx.comments ? (await ctx.comments()).length : null;
    const summary = [
      ...head,
      ...lists,
      `open comment threads: ${threads ?? "unknown here (use get_comments)"}`,
      `outline of ${page.name} (${page.path}), ${OUTLINE_DEPTH} levels, no styles; get_page_tree has the rest:`,
    ].join("\n");

    const outline = printJsx(doc, page.root, { depth: OUTLINE_DEPTH, styles: false }).split("\n");
    const room = DESIGN_CONTEXT_MAX_CHARS - summary.length - 1;
    const body = fitLines(
      outline,
      room,
      (n) => `… ${n} more outline lines (use get_page_tree with a rootId to read a part)`,
    );
    // The lists' shares are fixed, so this only bites if a future change outgrows them.
    const text = clip(`${summary}\n${body.join("\n")}`, DESIGN_CONTEXT_MAX_CHARS);
    return { text, nodeIds: [page.root] };
  },
});
