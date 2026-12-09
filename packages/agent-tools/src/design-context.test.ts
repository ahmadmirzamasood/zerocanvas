import { type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { DESIGN_CONTEXT_MAX_CHARS } from "./design-context.ts";
import { type CommentSummary, runTool, type ToolContext } from "./index.ts";

const PROJECT = "0190f5d6-8f0e-7c3a-9b1e-2f4a5b6c7d8e";
const landing = (): ProjectDocument =>
  templateDocument("landing", { projectId: PROJECT, framework: "nextjs" });

let seq = 0;
const ctxFor = (doc: ProjectDocument, extra: Partial<ToolContext> = {}): ToolContext => ({
  doc,
  newId: () => `dc${++seq}`,
  ...extra,
});

async function apply(doc: ProjectDocument, name: string, input: unknown) {
  const result = await runTool(name, ctxFor(doc), input);
  expect(result.isError, result.text).toBeFalsy();
  const applied = applyTransaction(doc, result.ops ?? [], { pagesPerProject: 50 });
  if (!applied.ok) throw new Error(`${name}: ${applied.error.message}`);
  return applied.doc;
}

const comments = async (): Promise<CommentSummary[]> => [
  { id: "t1", nodeId: null, author: "Ann", text: "One" },
  { id: "t2", nodeId: null, author: "Bo", text: "Two", replies: [{ author: "Ann", text: "ok" }] },
];

describe("get_design_context", () => {
  it("orients an agent in one call: project, pages, variables, components, outline, comments", async () => {
    let doc = landing();
    doc = await apply(doc, "upsert_variables", {
      variables: [{ name: "Brand", type: "color", group: "colors", value: "#4f46e5" }],
    });
    const out = await runTool(
      "get_design_context",
      ctxFor(doc, { comments, projectName: "Acme site" }),
      {},
    );
    expect(out.isError).toBeFalsy();
    const page = doc.pages[0];
    if (!page) throw new Error("no page");
    expect(out.text).toContain('project: "Acme site" (nextjs)');
    expect(out.text).toMatch(/^breakpoints: desktop \d+px/m);
    expect(out.text).toContain(`pages (${doc.pages.length}):`);
    expect(out.text).toContain(`[${page.id}] ${page.name} ${page.path} body=${page.root}`);
    expect(out.text).toContain(`variables (${Object.keys(doc.variables).length}):`);
    expect(out.text).toContain('"Brand"');
    expect(out.text).toContain(`components (${Object.keys(doc.components).length})`);
    expect(out.text).toContain("open comment threads: 2");
    expect(out.text).toContain(`outline of ${page.name}`);
    expect(out.text).toContain(`<Frame id="${page.root}"`);
    // An outline, not the full styles: the agent asks get_page_tree for those.
    expect(out.text).not.toMatch(/padding=|gap=/);
    expect(out.nodeIds).toEqual([page.root]);
  });

  it("leaves out what the caller can't know, and says so instead of guessing", async () => {
    const out = await runTool("get_design_context", ctxFor(landing()), {});
    expect(out.text).not.toContain("project:");
    expect(out.text).toContain("framework: nextjs");
    expect(out.text).toContain("open comment threads: unknown here (use get_comments)");
  });

  it("outlines another page by id and rejects an unknown one", async () => {
    let doc = landing();
    doc = await apply(doc, "add_page", { name: "Pricing", path: "/pricing" });
    const pricing = doc.pages.find((p) => p.path === "/pricing");
    if (!pricing) throw new Error("no page");
    const out = await runTool("get_design_context", ctxFor(doc), { pageId: pricing.id });
    expect(out.text).toContain("outline of Pricing");
    expect(out.text).toContain(`<Frame id="${pricing.root}"`);
    const bad = await runTool("get_design_context", ctxFor(doc), { pageId: "nope" });
    expect(bad).toMatchObject({ isError: true });
  });

  it("stays under the character budget on a 300-layer page, with a clear truncation note", async () => {
    let doc = landing();
    const body = doc.pages[0]?.root as string;
    const rows = Array.from(
      { length: 150 },
      (_, i) =>
        `<Stack name="Row ${i} with a fairly long descriptive layer name"><Text tag="p">Paragraph ${i}: ${"lorem ipsum ".repeat(8)}</Text></Stack>`,
    ).join("");
    doc = await apply(doc, "insert_nodes", { parentId: body, jsx: rows });
    expect(Object.keys(doc.nodes).length).toBeGreaterThan(300);
    const out = await runTool("get_design_context", ctxFor(doc, { comments }), {});
    expect(out.isError).toBeFalsy();
    expect(out.text.length).toBeLessThanOrEqual(DESIGN_CONTEXT_MAX_CHARS);
    expect(out.text).toMatch(/… \d+ more outline lines \(use get_page_tree/);
    // The summary sections above the outline survive truncation.
    expect(out.text).toContain("open comment threads: 2");
  });
});
