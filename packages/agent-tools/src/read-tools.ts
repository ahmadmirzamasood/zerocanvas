/** Read tools (ARCHITECTURE §9): compact text views of the project. They never change it. */
import {
  BREAKPOINT_IDS,
  idSchema,
  type Node,
  own,
  type Page,
  type ProjectDocument,
  type Variable,
} from "@zerocanvas/model";
import { z } from "zod";
import {
  clip,
  nodeOrFail,
  pageOfNode,
  pageOrFail,
  parentsOf,
  plainText,
  subtreeIds,
} from "./doc.ts";
import { printJsx } from "./jsx.ts";
import { defineTool, ToolError } from "./tool.ts";

/** Lines shared with get_design_context, so both tools describe the project the same way. */
export const fmtBreakpoints = (doc: ProjectDocument) =>
  BREAKPOINT_IDS.filter((b) => doc.breakpoints[b] != null)
    .map((b) => `${b} ${doc.breakpoints[b]?.width}px`)
    .join(", ");

export const fmtPage = (p: Page) =>
  `[${p.id}] ${p.name} ${p.path} body=${p.root} title=${JSON.stringify(p.seo.title)}`;

/** One line per component, with how many instances use it. */
export function fmtComponents(doc: ProjectDocument): string[] {
  const count = new Map<string, number>();
  for (const n of Object.values(doc.nodes))
    if (n.type === "instance") count.set(n.componentId, (count.get(n.componentId) ?? 0) + 1);
  return Object.values(doc.components).map((c) => {
    const props = c.props.map((p) => `${p.name}:${p.type}`).join(", ");
    const variants = c.variantProps.map((v) => `${v.name}=${v.values.join("|")}`).join(", ");
    return `[${c.id}] ${c.name} root=${c.root} instances=${count.get(c.id) ?? 0} props(${props}) variants(${variants})`;
  });
}

export const getProjectTool = defineTool({
  name: "get_project",
  description:
    "Overview of the project: framework, breakpoints, pages, and how many layers, components, " +
    "variables and assets it has. get_design_context gives more in one call.",
  kind: "read",
  input: z.strictObject({}),
  run({ doc }) {
    const lines = [
      `framework: ${doc.framework}`,
      `breakpoints: ${fmtBreakpoints(doc)}`,
      `pages (${doc.pages.length}): ${doc.pages.map((p) => `${p.name} ${p.path} [${p.id}]`).join("; ")}`,
      `layers: ${Object.keys(doc.nodes).length}, components: ${Object.keys(doc.components).length}, ` +
        `variables: ${Object.keys(doc.variables).length}, assets: ${Object.keys(doc.assets).length}`,
    ];
    return { text: lines.join("\n") };
  },
});

export const listPagesTool = defineTool({
  name: "list_pages",
  description: "Pages with their id, path, body layer id and SEO title.",
  kind: "read",
  input: z.strictObject({}),
  run({ doc }) {
    return { text: doc.pages.map(fmtPage).join("\n") };
  },
});

export const getPageTreeTool = defineTool({
  name: "get_page_tree",
  description:
    "A page (or one layer's subtree) in the JSX-like notation insert_nodes accepts. " +
    'Example: {"pageId":"home","depth":2,"styles":false} for a quick outline.',
  kind: "read",
  input: z.strictObject({
    pageId: idSchema.optional().describe("Default: the first page"),
    rootId: idSchema.optional().describe("Print this layer's subtree instead of the page"),
    depth: z.number().int().min(0).max(50).optional().describe("Levels below the root"),
    styles: z.boolean().optional().describe("Include style props (default true)"),
  }),
  run({ doc }, input) {
    const root = input.rootId ?? pageOrFail(doc, input.pageId).root;
    nodeOrFail(doc, root);
    const text = printJsx(doc, root, { depth: input.depth, styles: input.styles });
    return { text: clip(text, 60_000), nodeIds: [root] };
  },
});

export const getNodeTool = defineTool({
  name: "get_node",
  description: "One layer as JSON (all fields, every breakpoint), with its parent and page.",
  kind: "read",
  input: z.strictObject({ nodeId: idSchema }),
  run({ doc }, { nodeId }) {
    const node = nodeOrFail(doc, nodeId);
    const parents = parentsOf(doc);
    const page = pageOfNode(doc, nodeId, parents);
    const head = `parent: ${parents.get(nodeId) ?? "none"}, page: ${page ? page.id : "component layer"}`;
    return { text: `${head}\n${JSON.stringify(node)}`, nodeIds: [nodeId] };
  },
});

export const findNodesTool = defineTool({
  name: "find_nodes",
  description:
    "Find layers by name, text or id (case-insensitive) and/or type. " +
    'Example: {"query":"pricing","type":"frame"}.',
  kind: "read",
  input: z.strictObject({
    query: z.string().max(200).optional(),
    type: z.enum(["frame", "text", "image", "link", "icon", "embed", "instance"]).optional(),
    pageId: idSchema.optional(),
    limit: z.number().int().min(1).max(200).optional().describe("Default 30"),
  }),
  run({ doc }, input) {
    const q = input.query?.toLowerCase();
    const scope = input.pageId
      ? subtreeIds(doc, pageOrFail(doc, input.pageId).root)
      : Object.keys(doc.nodes);
    const parents = parentsOf(doc);
    const hits: Node[] = [];
    for (const id of scope) {
      const n = doc.nodes[id] as Node;
      if (input.type && n.type !== input.type) continue;
      if (q && ![n.id, n.name, plainText(n)].some((s) => s.toLowerCase().includes(q))) continue;
      hits.push(n);
      if (hits.length >= (input.limit ?? 30)) break;
    }
    if (!hits.length) return { text: "No matching layers." };
    return {
      text: hits
        .map((n) => {
          const page = pageOfNode(doc, n.id, parents);
          const text = plainText(n);
          return `[${n.id}] ${n.type} <${n.tag}> ${JSON.stringify(n.name)}${text ? ` text=${JSON.stringify(clip(text, 80))}` : ""} page=${page?.id ?? "component"}`;
        })
        .join("\n"),
      nodeIds: hits.map((n) => n.id),
    };
  },
});

export const fmtVar = (v: Variable) => {
  const val = (x: unknown) => (typeof x === "object" ? JSON.stringify(x) : String(x));
  const per = BREAKPOINT_IDS.map((b) => (v.value[b] === undefined ? "" : `${b}=${val(v.value[b])}`))
    .filter(Boolean)
    .join(" ");
  return `[${v.id}] ${v.type} ${JSON.stringify(v.name)} ${v.cssName} group=${JSON.stringify(v.group)} ${per}`;
};

export const getVariablesTool = defineTool({
  name: "get_variables",
  description: 'Variables (color, spacing, font). Reference one in a value as "$<id>".',
  kind: "read",
  input: z.strictObject({ type: z.enum(["color", "spacing", "font"]).optional() }),
  run({ doc }, { type }) {
    const vars = Object.values(doc.variables).filter((v) => !type || v.type === type);
    return { text: vars.length ? vars.map(fmtVar).join("\n") : "No variables yet." };
  },
});

export const getComponentsTool = defineTool({
  name: "get_components",
  description: "Components with their root layer, props and variant props.",
  kind: "read",
  input: z.strictObject({}),
  run({ doc }) {
    const lines = fmtComponents(doc);
    return { text: lines.length ? lines.join("\n") : "No components yet." };
  },
});

export const listAssetsTool = defineTool({
  name: "list_assets",
  description: 'Uploaded images. Use an id as <Image asset="<id>" alt="…" />.',
  kind: "read",
  input: z.strictObject({}),
  run({ doc }) {
    const assets = Object.values(doc.assets);
    if (!assets.length) return { text: "No assets yet. Images can stay placeholders." };
    return {
      text: assets
        .map(
          (a) =>
            `[${a.id}] ${JSON.stringify(a.name)} ${a.mime} ${a.width}x${a.height} alt=${JSON.stringify(a.alt ?? "")}`,
        )
        .join("\n"),
    };
  },
});

export const readCodeFileTool = defineTool({
  name: "read_code_file",
  description:
    "Generated project code (read-only; change the design instead). Without a path, lists the files.",
  kind: "read",
  input: z.strictObject({
    path: z.string().max(300).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  }),
  async run(ctx, input) {
    if (!ctx.files) throw new ToolError("Generated code isn't available here.");
    const files = await ctx.files();
    if (!input.path)
      return {
        text: Object.entries(files)
          .map(([p, c]) => `${p} (${c.split("\n").length} lines)`)
          .join("\n"),
      };
    const content = own(files, input.path);
    if (content === undefined)
      throw new ToolError(`No file "${input.path}". Call without a path to list files.`);
    const lines = content.split("\n");
    const from = (input.startLine ?? 1) - 1;
    const to = Math.min(lines.length, input.endLine ?? from + 400);
    const body = lines
      .slice(from, to)
      .map((l, i) => `${from + i + 1}\t${l}`)
      .join("\n");
    const more = to < lines.length ? `\n… ${lines.length - to} more lines (use startLine)` : "";
    return { text: `${body}${more}` };
  },
});

export const getCommentsTool = defineTool({
  name: "get_comments",
  description: "Open comments on the project, with the layer they're pinned to.",
  kind: "read",
  input: z.strictObject({}),
  async run(ctx) {
    const comments = ctx.comments ? await ctx.comments() : [];
    if (!comments.length) return { text: "No open comments." };
    // A thread whose layer was deleted is "detached": say so, so the model doesn't look for it.
    const where = (nodeId: string | null) =>
      nodeId === null ? "page" : own(ctx.doc.nodes, nodeId) ? nodeId : `${nodeId} (layer deleted)`;
    const quote = (s: string, n: number) => JSON.stringify(clip(s, n));
    // A visitor can type a team member's name, so say which authors have no account.
    const by = (c: { author: string; guest?: boolean }) =>
      `${c.guest ? "unverified site visitor " : ""}${quote(c.author, 80)}`;
    return {
      text: comments
        .slice(0, 50)
        .map((c) =>
          [
            `[${c.id}] on ${where(c.nodeId)} by ${by(c)}: ${quote(c.text, 500)}`,
            ...(c.replies ?? [])
              .slice(-10)
              .map(
                (r) =>
                  `  reply by ${by(r)}${r.via ? ` via agent ${quote(r.via, 80)}` : ""}: ${quote(r.text, 500)}`,
              ),
          ].join("\n"),
        )
        .join("\n"),
      nodeIds: comments.flatMap((c) =>
        c.nodeId && own(ctx.doc.nodes, c.nodeId) ? [c.nodeId] : [],
      ),
    };
  },
});

export const READ_TOOLS = [
  getProjectTool,
  listPagesTool,
  getPageTreeTool,
  getNodeTool,
  findNodesTool,
  getVariablesTool,
  getComponentsTool,
  listAssetsTool,
  readCodeFileTool,
  getCommentsTool,
];
