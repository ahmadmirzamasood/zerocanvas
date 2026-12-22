/** P7-14: the link that opens a project's Preview, with what a click-through would trip on. */
import { type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { applyTransaction } from "@zerocanvas/ops";
import { describe, expect, it } from "vitest";
import { runTool, type ToolContext } from "./index.ts";

const PROJECT = "0190f5d6-8f0e-7c3a-9b1e-2f4a5b6c7d8e";
const projectUrl = `https://app.test/p/${PROJECT}`;
let seq = 0;
const ctxFor = (doc: ProjectDocument): ToolContext => ({
  doc,
  newId: () => `pl${++seq}`,
  projectUrl,
});

async function apply(doc: ProjectDocument, name: string, input: unknown) {
  const result = await runTool(name, ctxFor(doc), input);
  expect(result.isError, result.text).toBeFalsy();
  const applied = applyTransaction(doc, result.ops ?? [], { pagesPerProject: 50 });
  if (!applied.ok) throw new Error(`${name}: ${applied.error.message}`);
  return applied.doc;
}

/** Home plus a Pricing page, with nothing linking them yet. */
async function twoPages() {
  const blank = templateDocument("blank", { projectId: PROJECT, framework: "nextjs" });
  const doc = await apply(blank, "add_page", { name: "Pricing", path: "/pricing" });
  const [home, pricing] = doc.pages;
  if (!home || !pricing) throw new Error("expected two pages");
  return { doc, home, pricing };
}

const link = async (doc: ProjectDocument, parentId: string, jsx: string) =>
  apply(doc, "insert_nodes", { parentId, jsx });
const preview = (doc: ProjectDocument, input = {}) =>
  runTool("get_preview_link", ctxFor(doc), input);

describe("get_preview_link", () => {
  it("opens Preview on the first page, or the page asked for", async () => {
    const { doc, home, pricing } = await twoPages();
    expect((await preview(doc)).text).toContain(`${projectUrl}?preview=${home.id}`);
    expect((await preview(doc, { pageId: pricing.id })).text).toContain(
      `${projectUrl}?preview=${pricing.id}`,
    );
    expect(await preview(doc, { pageId: "nope" })).toMatchObject({ isError: true });
  });

  it("names pages no click reaches from the start page", async () => {
    const { doc, home, pricing } = await twoPages();
    expect((await preview(doc)).text).toContain(`not reachable by clicking: ${pricing.path}`);
    const linked = await link(
      doc,
      home.root,
      `<Button page="${pricing.id}"><Text>Pricing</Text></Button>`,
    );
    expect((await preview(linked)).text).toContain("Every page can be reached by clicking.");
  });

  it("follows path links, in rich text too, ignoring query and anchor", async () => {
    const { doc, home } = await twoPages();
    const linked = await link(
      doc,
      home.root,
      '<Text>See <a href="/pricing/?plan=pro#faq">pricing</a></Text>',
    );
    expect((await preview(linked)).text).toContain("Every page can be reached by clicking.");
  });

  it("lists links that go nowhere: # and paths with no page", async () => {
    const { doc, home } = await twoPages();
    const linked = await link(
      doc,
      home.root,
      '<Link id="dead" href="#"><Text>Soon</Text></Link><Link id="gone" href="/missing"><Text>Gone</Text></Link><Link id="ok" href="https://example.com"><Text>Out</Text></Link>',
    );
    const { text } = await preview(linked);
    expect(text).toContain("dead: # goes nowhere");
    expect(text).toContain("gone: no page at /missing");
    expect(text).not.toContain("ok:");
  });

  it("follows links inside a component's instances, with their overrides", async () => {
    const { doc, home, pricing } = await twoPages();
    let d = await link(
      doc,
      home.root,
      `<Stack id="nav"><Link page="${pricing.id}"><Text>Pricing</Text></Link></Stack>`,
    );
    d = await apply(d, "create_component", { nodeId: "nav", name: "Nav" });
    expect(Object.keys(d.components)).toHaveLength(1);
    expect((await preview(d)).text).toContain("Every page can be reached by clicking.");

    const [component] = Object.values(d.components);
    const instance = Object.values(d.nodes).find((n) => n.type === "instance");
    const inner = Object.values(d.nodes).find((n) => n.type === "link");
    if (!component || instance?.type !== "instance" || !inner) throw new Error("no instance");
    component.props.push({
      name: "to",
      type: "link",
      default: "/pricing",
      target: { nodeId: inner.id, field: "href" },
    });
    instance.overrides.props.to = "/missing";
    const { text } = await preview(d);
    expect(text).toContain("no page at /missing");
    expect(text).toContain("not reachable by clicking: /pricing");
  });

  it("is unavailable where the project's address isn't known", async () => {
    const { doc } = await twoPages();
    expect((await runTool("get_preview_link", { doc }, {})).text).toContain("isn't available here");
  });
});
