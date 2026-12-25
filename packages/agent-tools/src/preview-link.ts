/**
 * `get_preview_link` (P7-14): how an agent hands over a clickable prototype. Pages linked with
 * `page` or a path already work in the editor's Preview, so this returns the address that opens
 * it, for people who can open the project. It publishes nothing and makes nothing public.
 */
import {
  childrenOf,
  type InstanceNode,
  idSchema,
  own,
  type Page,
  type ProjectDocument,
} from "@zerocanvas/model";
import { z } from "zod";
import { clip, pageOrFail } from "./doc.ts";
import { defineTool, ToolError } from "./tool.ts";

type PageLink = { nodeId: string; href: string };
/** What an instance changes in its component's layers, as far as links go. */
type Overlay = Map<string, { href?: string; hidden?: boolean; content?: { href?: string }[] }>;

function overlayOf(doc: ProjectDocument, n: InstanceNode): Overlay {
  const out: Overlay = new Map();
  // As in the renderer: per-layer overrides inline the instance, and hrefs stay the component's.
  const inline = Object.keys(n.overrides.nodes).length > 0;
  for (const p of own(doc.components, n.componentId)?.props ?? []) {
    const value = Object.hasOwn(n.overrides.props, p.name) ? n.overrides.props[p.name] : p.default;
    const o = out.get(p.target.nodeId) ?? {};
    if (p.target.field === "href" && typeof value === "string" && !inline) o.href = value;
    if (p.target.field === "visible" && value === false) o.hidden = true;
    if (p.target.field === "content" && typeof value === "string") o.content = [];
    out.set(p.target.nodeId, o);
  }
  for (const [id, override] of Object.entries(n.overrides.nodes))
    if (override.content) out.set(id, { ...out.get(id), content: override.content });
  return out;
}

/** Every link on a page, through component instances. */
function linksOf(doc: ProjectDocument, page: Page): PageLink[] {
  const out: PageLink[] = [];
  const walk = (id: string, overlay: Overlay, inside: readonly string[]) => {
    const node = own(doc.nodes, id);
    const o = overlay.get(id) ?? {};
    if (!node || o.hidden) return;
    if (node.type === "link") {
      const { target } = node;
      const path =
        target.type === "url"
          ? target.href
          : (doc.pages.find((p) => p.id === target.pageId)?.path ?? "/");
      out.push({ nodeId: id, href: o.href ?? path });
    }
    if (node.type === "text")
      for (const span of o.content ?? node.content)
        if (span.href) out.push({ nodeId: id, href: span.href });
    if (node.type === "instance") {
      const component = own(doc.components, node.componentId);
      if (component && !inside.includes(component.id))
        walk(component.root, overlayOf(doc, node), [...inside, component.id]);
    }
    for (const child of childrenOf(node)) walk(child, overlay, inside);
  };
  walk(page.root, new Map(), []);
  return out;
}

/** The page path of a site link, as Preview reads it: no query, anchor or trailing slash. */
const pathOf = (href: string) => href.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1");

const MAX_LISTED = 50;

export const getPreviewLinkTool = defineTool({
  name: "get_preview_link",
  description:
    "A link that opens the project's Preview full screen, where links between pages work, so the " +
    "user can click through the design as a prototype. Only people signed in to the project's " +
    "workspace can open it; nothing is published. Link pages first (Link or Button with page). " +
    "Also lists links that go nowhere and pages no click reaches from the start page.",
  kind: "verify",
  input: z.strictObject({
    pageId: idSchema.optional().describe("Page to start on; default the first page"),
  }),
  run(ctx, input) {
    if (!ctx.projectUrl) throw new ToolError("The Preview link isn't available here.");
    const start = pageOrFail(ctx.doc, input.pageId);
    const byPath = new Map(ctx.doc.pages.map((p) => [pathOf(p.path), p]));
    const reached = new Set([start.id]);
    const problems = new Set<string>();
    // Every page is read for dead links; only those reached add pages to click through to.
    const targets = new Map<string, string[]>();
    for (const page of ctx.doc.pages) {
      const next: string[] = [];
      for (const { nodeId, href } of linksOf(ctx.doc, page)) {
        if (href === "" || href === "#") problems.add(`${nodeId}: # goes nowhere`);
        if (!href.startsWith("/") || href.startsWith("//")) continue;
        const target = byPath.get(pathOf(href));
        if (target) next.push(target.id);
        else problems.add(`${nodeId}: no page at ${clip(pathOf(href), 200)}`);
      }
      targets.set(page.id, next);
    }
    // A Set visits what is added while it is iterated.
    for (const id of reached) for (const next of targets.get(id) ?? []) reached.add(next);
    const missed = ctx.doc.pages.filter((p) => !reached.has(p.id)).map((p) => p.path);
    const dead = [...problems];
    return {
      text: [
        `Preview, starting on ${start.path}: ${ctx.projectUrl}?preview=${start.id}`,
        "It opens for people signed in to this workspace. For anyone else, the user can create a temporary link in the editor.",
        missed.length
          ? `Pages not reachable by clicking: ${missed.join(", ")}`
          : "Every page can be reached by clicking.",
        ...(dead.length ? ["Links to fix:", ...dead.slice(0, MAX_LISTED)] : []),
        ...(dead.length > MAX_LISTED ? [`…and ${dead.length - MAX_LISTED} more`] : []),
      ].join("\n"),
    };
  },
});
