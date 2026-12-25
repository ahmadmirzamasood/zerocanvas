/**
 * Design tools (ARCHITECTURE §9). Each returns ops; the caller validates and applies them, so
 * every agent or MCP change goes through the same validator as an edit in the editor.
 */
import {
  BREAKPOINT_IDS,
  type Component,
  childrenOf,
  type InstanceNode,
  idSchema,
  type Node,
  newPage,
  own,
  PROP_KEYS,
  type PropKey,
  propValueSchema,
  type TextSpan,
  type Variable,
} from "@zerocanvas/model";
import {
  applyTransaction,
  deleteComponentOps,
  deleteVariableOps,
  duplicateOps,
  instancesOf,
  type Op,
} from "@zerocanvas/ops";
import { z } from "zod";
import { nodeOrFail, pageOrFail, parentsOf, subtreeIds } from "./doc.ts";
import { buildNodes, normalizeProp, parseJsx } from "./jsx.ts";
import { setAnimationInput, setAnimationOps, setAnimationTool } from "./set-animation.ts";
import { defineTool, ToolError } from "./tool.ts";

const breakpoint = z.enum(BREAKPOINT_IDS);
const propKey = z.enum(PROP_KEYS as [PropKey, ...PropKey[]]);

export const insertNodesTool = defineTool({
  name: "insert_nodes",
  description:
    "Insert layers written in the JSX-like notation (the one get_page_tree prints). Elements: " +
    "Stack (column), Row, Grid, Frame, Text (tag p/h1–h6/span…; inline b, i, u, a, br), Image " +
    "(asset, alt; no asset = placeholder), Link/Button (href or page), Icon (set, icon), " +
    "Instance (component). Attributes are style props by name with tablet:/mobile: prefixes; " +
    'values "text", {json} or "$variableId". Shorthands: width/height "fill"|"fit"|px, ' +
    'padding "v h", fill "#hex". Give ids to layers you will change later. Example: ' +
    '{"parentId":"body","jsx":"<Stack id=\\"hero\\" tag=\\"section\\" padding=\\"96 32\\" gap={16} ' +
    'align=\\"center\\"><Text tag=\\"h1\\" fontSize={56} mobile:fontSize={36}>Hello</Text></Stack>"}',
  kind: "write",
  input: z.strictObject({
    parentId: idSchema.describe("A frame or link (e.g. a page body id from list_pages)"),
    index: z.number().int().min(0).optional().describe("Position among children; default last"),
    jsx: z.string().min(1).max(100_000),
  }),
  run(ctx, input) {
    const parent = nodeOrFail(ctx.doc, input.parentId);
    if (parent.type !== "frame" && parent.type !== "link")
      throw new ToolError(`"${input.parentId}" is a ${parent.type}; insert into a frame or link.`);
    const subtrees = buildNodes(parseJsx(input.jsx), ctx);
    if (!subtrees.length) throw new ToolError("No elements in jsx.");
    const start = Math.min(input.index ?? childrenOf(parent).length, childrenOf(parent).length);
    const ops: Op[] = subtrees.map((nodes, i) => ({
      op: "insertNodes",
      parentId: input.parentId,
      index: start + i,
      nodes,
    }));
    const all = subtrees.flat();
    const roots = subtrees.map((s) => (s[0] as Node).id);
    return {
      ops,
      nodeIds: all.map((n) => n.id),
      text: `Inserted ${all.length} layer(s) into ${input.parentId}; root id(s): ${roots.join(", ")}.`,
    };
  },
});

const fieldsInput = z
  .strictObject({
    name: z.string().max(200),
    tag: z.string().max(20),
    text: z.string().max(100_000).describe("Plain text; replaces the content"),
    content: z.array(z.record(z.string(), z.unknown())).max(1000).describe("Rich text spans"),
    alt: z.string().max(1000),
    decorative: z.boolean(),
    asset: idSchema.nullable(),
    fit: z.enum(["fill", "fit", "crop", "tile"]),
    href: z.string().max(2048),
    page: idSchema.describe("Link to a page instead of a URL"),
    newTab: z.boolean(),
    ariaLabel: z.string().max(500).nullable(),
    hidden: z.strictObject({
      desktop: z.boolean().optional(),
      tablet: z.boolean().optional(),
      mobile: z.boolean().optional(),
    }),
  })
  .partial();

export const updateNodeTool = defineTool({
  name: "update_node",
  description:
    "Change a layer's fields and/or style. style is per breakpoint; a null value resets the prop " +
    '(desktop: default, tablet/mobile: inherit). Same shorthands as insert_nodes. Example: {"nodeId":' +
    '"hero","style":{"desktop":{"padding":"120 32"},"mobile":{"padding":24,"direction":"column"}},' +
    '"fields":{"text":"New headline"}}',
  kind: "write",
  input: z.strictObject({
    nodeId: idSchema,
    fields: fieldsInput.optional(),
    style: z.partialRecord(breakpoint, z.record(z.string(), z.unknown())).optional(),
  }),
  run({ doc }, input) {
    const node = nodeOrFail(doc, input.nodeId);
    const ops: Op[] = [];
    const f = input.fields ?? {};
    const set: Record<string, unknown> = {};
    if (f.name !== undefined) set.name = f.name;
    if (f.tag !== undefined) set.tag = f.tag;
    if (f.text !== undefined) set.content = [{ text: f.text } satisfies TextSpan];
    if (f.content !== undefined) set.content = f.content;
    if (f.alt !== undefined) set.alt = f.alt;
    if (f.decorative !== undefined) set.decorative = f.decorative;
    if (f.asset !== undefined) set.assetId = f.asset;
    if (f.fit !== undefined) set.fit = f.fit;
    if (f.href !== undefined) set.target = { type: "url", href: f.href };
    if (f.page !== undefined) set.target = { type: "page", pageId: f.page };
    if (f.newTab !== undefined) set.newTab = f.newTab;
    if (f.ariaLabel !== undefined) set.ariaLabel = f.ariaLabel;
    if (f.hidden !== undefined) set.hidden = f.hidden;
    if (Object.keys(set).length) ops.push({ op: "setNodeFields", nodeId: node.id, fields: set });
    for (const [bp, props] of Object.entries(input.style ?? {})) {
      for (const [key, value] of Object.entries(props ?? {})) {
        const k = propKey.safeParse(key);
        if (!k.success) throw new ToolError(`Unknown style prop "${key}".`);
        const b = bp as (typeof BREAKPOINT_IDS)[number];
        ops.push(
          value === null
            ? { op: "resetProp", nodeId: node.id, breakpoint: b, key: k.data }
            : {
                op: "setProp",
                nodeId: node.id,
                breakpoint: b,
                key: k.data,
                value: normalizeProp(k.data, value),
              },
        );
      }
    }
    if (!ops.length) throw new ToolError("Nothing to change: pass fields and/or style.");
    return { ops, nodeIds: [node.id], text: `Updated ${node.id} (${ops.length} change(s)).` };
  },
});

export const moveNodeTool = defineTool({
  name: "move_node",
  description: "Move a layer into another frame or link, at an index among its children.",
  kind: "write",
  input: z.strictObject({ nodeId: idSchema, parentId: idSchema, index: z.number().int().min(0) }),
  run({ doc }, input) {
    nodeOrFail(doc, input.nodeId);
    nodeOrFail(doc, input.parentId);
    return {
      ops: [{ op: "moveNode", ...input }],
      nodeIds: [input.nodeId],
      text: `Moved ${input.nodeId} into ${input.parentId} at ${input.index}.`,
    };
  },
});

/** A guard against one injected instruction wiping a project; history still restores it. */
const MAX_DELETED_LAYERS = 500;

export const deleteNodesTool = defineTool({
  name: "delete_nodes",
  description: `Delete layers and everything inside them, up to ${MAX_DELETED_LAYERS} layers a call. Page bodies can't be deleted.`,
  kind: "write",
  input: z.strictObject({ nodeIds: z.array(idSchema).min(1).max(200) }),
  run({ doc }, { nodeIds }) {
    const parents = parentsOf(doc);
    const set = new Set(nodeIds);
    const roots = new Set(doc.pages.map((p) => p.root));
    const ops: Op[] = [];
    for (const id of set) {
      nodeOrFail(doc, id);
      if (roots.has(id))
        throw new ToolError(`${id} is a page body; use update_page or delete its children.`);
      let up = parents.get(id);
      let covered = false;
      while (up) {
        if (set.has(up)) covered = true;
        up = parents.get(up);
      }
      if (!covered) ops.push({ op: "deleteNode", nodeId: id });
    }
    const removed = new Set(nodeIds.flatMap((id) => subtreeIds(doc, id))).size;
    if (removed > MAX_DELETED_LAYERS)
      throw new ToolError(
        `That would delete ${removed} layers; one call can delete ${MAX_DELETED_LAYERS}. Check this is what the user asked for, then delete smaller parts.`,
      );
    return { ops, text: `Deleted ${ops.length} layer(s) (${removed} including children).` };
  },
});

export const duplicateNodesTool = defineTool({
  name: "duplicate_nodes",
  description:
    "Copy layers with everything inside them, each copy placed right after its original. Copies " +
    "get new ids and keep component instances, variable bindings and animations. A layer inside " +
    "another listed layer is copied once, with its parent. Page bodies can't be duplicated. " +
    "Returns the copies' root ids, in the order given; rename them with update_node.",
  kind: "write",
  input: z.strictObject({ nodeIds: z.array(idSchema).min(1).max(100) }),
  run(ctx, { nodeIds }) {
    const { doc } = ctx;
    const parents = parentsOf(doc);
    for (const id of nodeIds) {
      nodeOrFail(doc, id);
      if (!parents.has(id))
        throw new ToolError(
          `${id} is a page body or component root; duplicate its children, or use add_page.`,
        );
    }
    const { ops, copies } = duplicateOps(doc, parents, nodeIds, ctx.newId);
    const nodes = ops.flatMap((op) => (op.op === "insertNodes" ? op.nodes : []));
    return {
      ops,
      nodeIds: nodes.map((n) => n.id),
      text: `Duplicated ${copies.length} layer(s) (${nodes.length} including children); copy id(s): ${copies.join(", ")}.`,
    };
  },
});

const BINDABLE = [
  "fill",
  "textColor",
  "borderColor",
  "gap",
  "rowGap",
  "padding",
  "radius",
  "width",
  "height",
  "font",
] as const;

export const bindVariableTool = defineTool({
  name: "bind_variable",
  description:
    "Bind a layer prop to a variable so it follows the variable everywhere. Colors: fill, " +
    "textColor, borderColor; spacing: gap, rowGap, padding (all sides), radius, width, height; font.",
  kind: "write",
  input: z.strictObject({
    nodeId: idSchema,
    prop: z.enum(BINDABLE),
    variableId: idSchema,
    breakpoint: breakpoint.optional().describe("Default desktop"),
  }),
  run({ doc }, input) {
    const node = nodeOrFail(doc, input.nodeId);
    const v = own(doc.variables, input.variableId);
    if (!v) throw new ToolError(`No variable "${input.variableId}". Use get_variables.`);
    const bp = input.breakpoint ?? "desktop";
    const ref = { var: v.id };
    let key: PropKey;
    let value: unknown;
    switch (input.prop) {
      case "borderColor": {
        const border = node.style[bp]?.border ?? node.style.desktop.border;
        if (!border)
          throw new ToolError(`${node.id} has no border; set one with update_node first.`);
        key = "border";
        value = { ...border, color: ref };
        break;
      }
      case "fill":
        key = "fill";
        value = { type: "solid", color: ref };
        break;
      default:
        key = input.prop;
        value = normalizeProp(key, `$${v.id}`);
    }
    return {
      ops: [{ op: "setProp", nodeId: node.id, breakpoint: bp, key, value }],
      nodeIds: [node.id],
      text: `Bound ${node.id}.${input.prop} (${bp}) to ${v.cssName}.`,
    };
  },
});

export const setAnimationDesignTool = defineTool({
  name: setAnimationTool.name,
  description: setAnimationTool.description,
  kind: "write",
  input: setAnimationInput,
  run({ doc }, input) {
    for (const id of input.nodeIds) nodeOrFail(doc, id);
    return {
      ops: setAnimationOps(input),
      nodeIds: input.nodeIds,
      text:
        input.animation === null
          ? "Removed the animation."
          : `Animated ${input.nodeIds.length} layer(s).`,
    };
  },
});

const kebab = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const variableInput = z.strictObject({
  id: idSchema.optional().describe("Existing id to update; omit to create"),
  name: z.string().min(1).max(100),
  type: z.enum(["color", "spacing", "font"]),
  group: z.string().max(100).optional(),
  value: z
    .unknown()
    .describe('color "#rrggbb", spacing px, font {family,weight,size,lineHeight,letterSpacing}'),
  tablet: z.unknown().optional(),
  mobile: z.unknown().optional(),
});

export const upsertVariablesTool = defineTool({
  name: "upsert_variables",
  description:
    'Create or update variables (CSS custom properties). Example: {"variables":[{"name":"Brand",' +
    '"type":"color","group":"colors","value":"#4f46e5"},{"name":"Section","type":"spacing",' +
    '"value":96,"mobile":48}]}. The result gives each new id; use it as "$<id>".',
  kind: "write",
  input: z.strictObject({ variables: z.array(variableInput).min(1).max(100) }),
  run(ctx, { variables }) {
    const taken = new Set(Object.values(ctx.doc.variables).map((v) => v.cssName));
    const ops: Op[] = [];
    const made: string[] = [];
    for (const input of variables) {
      const existing = input.id ? own(ctx.doc.variables, input.id) : undefined;
      if (input.id && !existing && own(ctx.doc.nodes, input.id))
        throw new ToolError(`"${input.id}" is a layer id.`);
      const group = input.group ?? existing?.group ?? "";
      let cssName = existing?.cssName;
      if (!cssName) {
        const base =
          `--${[kebab(group), kebab(input.name)].filter(Boolean).join("-") || "variable"}`.replace(
            /^--(?![a-z])/,
            "--v-",
          );
        cssName = base;
        for (let i = 2; taken.has(cssName); i++) cssName = `${base}-${i}`;
        taken.add(cssName);
      }
      const value: Record<string, unknown> = { desktop: input.value };
      if (input.tablet !== undefined) value.tablet = input.tablet;
      if (input.mobile !== undefined) value.mobile = input.mobile;
      const id = existing?.id ?? input.id ?? ctx.newId();
      ops.push({
        op: "upsertVariable",
        variable: { id, name: input.name, group, cssName, type: input.type, value } as Variable,
      });
      made.push(`${input.name}=${id} (${cssName})`);
    }
    return { ops, text: `Variables: ${made.join(", ")}.` };
  },
});

const INSTANCE_TAGS: ReadonlySet<string> = new Set([
  "div",
  "section",
  "header",
  "footer",
  "nav",
  "main",
  "aside",
  "article",
  "li",
]);

export const createComponentTool = defineTool({
  name: "create_component",
  description:
    "Turn a layer into a reusable component; the layer is replaced by an instance of it. Insert " +
    'more instances with <Instance component="<id>" />.',
  kind: "write",
  input: z.strictObject({
    nodeId: idSchema,
    name: z
      .string()
      .regex(/^[A-Z][A-Za-z0-9]{0,63}$/)
      .optional()
      .describe("PascalCase"),
  }),
  run(ctx, input) {
    const { doc } = ctx;
    const node = nodeOrFail(doc, input.nodeId);
    const parent = parentsOf(doc).get(node.id);
    if (!parent) throw new ToolError("Only a layer inside a page can become a component.");
    if (node.type === "instance") throw new ToolError(`${node.id} is already an instance.`);
    const names = new Set(Object.values(doc.components).map((c) => c.name));
    const base =
      input.name ??
      ((node.name || node.type)
        .replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ""))
        .replace(/^[^A-Za-z]+/, "")
        .replace(/^./, (c) => c.toUpperCase()) ||
        "Component");
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base}${i}`;
    const component: Component = {
      id: ctx.newId(),
      name,
      root: node.id,
      props: [],
      variantProps: [],
      variants: {},
    };
    const instance: InstanceNode = {
      id: ctx.newId(),
      type: "instance",
      name: node.name || name,
      tag: INSTANCE_TAGS.has(node.tag) ? (node.tag as InstanceNode["tag"]) : "div",
      style: { desktop: {} },
      componentId: component.id,
      overrides: { variant: {}, props: {}, nodes: {} },
    };
    const index = childrenOf(doc.nodes[parent] as Node).indexOf(node.id);
    const nodes = subtreeIds(doc, node.id).map((id) => doc.nodes[id] as Node);
    return {
      ops: [
        { op: "deleteNode", nodeId: node.id },
        { op: "addComponent", component, nodes },
        { op: "insertNodes", parentId: parent, index, nodes: [instance] },
      ],
      nodeIds: [instance.id],
      text: `Created component ${name} [${component.id}]; instance ${instance.id} replaces ${node.id}.`,
    };
  },
});

export const setInstanceOverridesTool = defineTool({
  name: "set_instance_overrides",
  description:
    "Set an instance's variant values and prop values (text, image asset id, link href, " +
    'visibility). null removes an override. Example: {"nodeId":"card2","variant":{"tone":"dark"},' +
    '"props":{"title":"Pro plan"}}',
  kind: "write",
  input: z.strictObject({
    nodeId: idSchema,
    variant: z.record(z.string(), z.string().nullable()).optional(),
    props: z.record(z.string(), propValueSchema).optional(),
  }),
  run({ doc }, input) {
    const node = nodeOrFail(doc, input.nodeId);
    if (node.type !== "instance") throw new ToolError(`${node.id} is not an instance.`);
    const ops: Op[] = [];
    for (const [key, value] of Object.entries(input.variant ?? {}))
      ops.push({
        op: "setInstanceOverride",
        nodeId: node.id,
        kind: "variant",
        key,
        ...(value === null ? {} : { value }),
      });
    for (const [key, value] of Object.entries(input.props ?? {}))
      ops.push({ op: "setInstanceOverride", nodeId: node.id, kind: "props", key, value });
    if (!ops.length) throw new ToolError("Nothing to change: pass variant and/or props.");
    return { ops, nodeIds: [node.id], text: `Set ${ops.length} override(s) on ${node.id}.` };
  },
});

export const deleteVariablesTool = defineTool({
  name: "delete_variables",
  description:
    "Delete variables. Every layer, instance override and variant style bound to one keeps the " +
    "value it showed at each breakpoint, as a plain value, so nothing changes on the page. " +
    'Example: {"variableIds":["v1","v2"]}',
  kind: "write",
  input: z.strictObject({ variableIds: z.array(idSchema).min(1).max(50) }),
  run({ doc }, { variableIds }) {
    const ids = [...new Set(variableIds)];
    for (const id of ids)
      if (!own(doc.variables, id)) throw new ToolError(`No variable "${id}". Use get_variables.`);
    // Each delete is built against the document the previous ones leave, so a value that used
    // two of the variables (a padding, say) ends up with both written in.
    const ops: Op[] = [];
    let preview = doc;
    for (const id of ids) {
      const step = deleteVariableOps(preview, id);
      ops.push(...step);
      const r = applyTransaction(preview, step, { pagesPerProject: Number.POSITIVE_INFINITY });
      if (!r.ok) throw new ToolError(`Couldn't delete ${id}: ${r.error.message}`);
      preview = r.doc;
    }
    const detached = ops.filter((o) => o.op !== "deleteVariable").length;
    return {
      ops,
      text: `Deleted ${ids.length} variable(s); ${detached} use(s) now hold their value directly.`,
    };
  },
});

export const deleteComponentTool = defineTool({
  name: "delete_component",
  description:
    "Delete a component. Each of its instances first becomes plain layers that look the same " +
    "(variant, prop values and overrides applied), so pages don't change. To edit a component " +
    'instead, use update_node on its main layers (ids from get_components). Example: {"componentId":"c1"}',
  kind: "write",
  input: z.strictObject({ componentId: idSchema }),
  run(ctx, { componentId }) {
    const c = own(ctx.doc.components, componentId);
    if (!c) throw new ToolError(`No component "${componentId}". Use get_components.`);
    const count = instancesOf(ctx.doc, componentId).length;
    const ops = deleteComponentOps(ctx.doc, componentId, ctx.newId);
    const nodeIds = ops.flatMap((o) => (o.op === "insertNodes" ? [o.nodes[0]?.id ?? ""] : []));
    return {
      ops,
      nodeIds: nodeIds.filter(Boolean),
      text:
        `Deleted component ${c.name} [${c.id}]; ${count} instance(s) became plain layers` +
        (nodeIds.length ? ` (new root ids: ${nodeIds.join(", ")}).` : "."),
    };
  },
});

export const addPageTool = defineTool({
  name: "add_page",
  description:
    'Add a page. path is "/" or lowercase segments like "/pricing". jsx (optional) fills its body. ' +
    'Example: {"name":"Pricing","path":"/pricing","jsx":"<Stack tag=\\"section\\">…</Stack>"}',
  kind: "write",
  input: z.strictObject({
    name: z.string().min(1).max(200),
    path: z.string().max(300),
    title: z.string().max(300).optional(),
    description: z.string().max(1000).optional(),
    jsx: z.string().max(100_000).optional(),
  }),
  run(ctx, input) {
    if (ctx.doc.pages.some((p) => p.path === input.path))
      throw new ToolError(`A page already uses ${input.path}.`);
    const { page, root } = newPage({
      id: ctx.newId(),
      rootId: ctx.newId(),
      name: input.name,
      path: input.path,
    });
    page.seo = {
      ...page.seo,
      title: input.title ?? input.name,
      description: input.description ?? "",
    };
    const subtrees = input.jsx ? buildNodes(parseJsx(input.jsx), ctx) : [];
    root.children = subtrees.map((s) => (s[0] as Node).id);
    const nodes = [root, ...subtrees.flat()];
    return {
      ops: [{ op: "addPage", index: ctx.doc.pages.length, page, nodes }],
      nodeIds: nodes.map((n) => n.id),
      text: `Added page ${input.name} [${page.id}] at ${input.path}; body ${root.id}.`,
    };
  },
});

export const updatePageTool = defineTool({
  name: "update_page",
  description: "Rename a page, change its path, or set its SEO title, description and noindex.",
  kind: "write",
  input: z.strictObject({
    pageId: idSchema,
    name: z.string().min(1).max(200).optional(),
    path: z.string().max(300).optional(),
    title: z.string().max(300).optional(),
    description: z.string().max(1000).optional(),
    noindex: z.boolean().optional(),
  }),
  run({ doc }, input) {
    const page = pageOrFail(doc, input.pageId);
    const fields: Record<string, unknown> = {};
    if (input.name !== undefined) fields.name = input.name;
    if (input.path !== undefined) fields.path = input.path;
    if (input.title !== undefined || input.description !== undefined || input.noindex !== undefined)
      fields.seo = {
        ...page.seo,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.noindex !== undefined ? { noindex: input.noindex } : {}),
      };
    if (!Object.keys(fields).length) throw new ToolError("Nothing to change.");
    return {
      ops: [{ op: "updatePage", pageId: page.id, fields } as Op],
      text: `Updated page ${page.id}.`,
    };
  },
});

export const DESIGN_TOOLS = [
  insertNodesTool,
  updateNodeTool,
  moveNodeTool,
  deleteNodesTool,
  duplicateNodesTool,
  bindVariableTool,
  setAnimationDesignTool,
  upsertVariablesTool,
  createComponentTool,
  setInstanceOverridesTool,
  deleteVariablesTool,
  deleteComponentTool,
  addPageTool,
  updatePageTool,
];
