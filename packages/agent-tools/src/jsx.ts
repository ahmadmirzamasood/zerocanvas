/**
 * The compact JSX-like layer notation agents read and write (ARCHITECTURE §9). One notation
 * both ways: `get_page_tree` prints layers in it and `insert_nodes` / `add_page` parse it, so a
 * model can copy what it reads. Only data comes out of it (nodes for an `insertNodes` op);
 * nothing is evaluated.
 *
 *   <Stack id="hero" name="Hero" tag="section" gap={24} padding="64 32" fill="#0f172a"
 *          mobile:padding={24}>
 *     <Text tag="h1" fontSize={56} fontWeight={700} textColor="#ffffff">Ship <b>faster</b></Text>
 *     <Link href="/signup" padding="12 24" fill="$brand" radius={8}>
 *       <Text tag="span" textColor="#ffffff">Get started</Text>
 *     </Link>
 *   </Stack>
 *
 * Attributes are node fields (id, name, tag, href, newTab, ariaLabel, alt, asset, decorative,
 * fit, set, icon, component, hidden) or style props by their model name, optionally prefixed
 * `tablet:` / `mobile:`. Values: "text", {json}, or a bare attribute for `true`. Shorthands:
 * width/height "fill" | "fit" | number; padding number | "v h" | "t r b l"; fill/textColor
 * "#hex" or "$variableId"; radius/gap number or "$variableId"; font "$variableId".
 */
import {
  BREAKPOINT_IDS,
  type BreakpointId as Breakpoint,
  childrenOf,
  type Node,
  own,
  PROP_KEYS,
  type ProjectDocument,
  type PropKey,
  type Props,
  type TextSpan,
} from "@zerocanvas/model";

export const JSX_MAX_CHARS = 100_000;
export const JSX_MAX_NODES = 500;

type Attr = { name: string; value: unknown };
export type JsxElement = { tag: string; attrs: Attr[]; children: JsxChild[] };
type JsxChild = JsxElement | { text: string };

export class JsxError extends Error {}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e] as string);
const encodeText = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const encodeAttr = (s: string) => encodeText(s).replace(/"/g, "&quot;");

/** Parses the notation into elements. Throws `JsxError` with a position on bad input. */
export function parseJsx(source: string): JsxElement[] {
  if (source.length > JSX_MAX_CHARS)
    throw new JsxError(`Input is over ${JSX_MAX_CHARS} characters`);
  let i = 0;
  const fail = (msg: string): never => {
    throw new JsxError(`${msg} at character ${i}`);
  };
  const ws = () => {
    while (i < source.length && /\s/.test(source[i] as string)) i++;
  };
  const name = () => {
    const m = /^[A-Za-z][A-Za-z0-9:_-]*/.exec(source.slice(i));
    if (!m) fail("Expected a name");
    i += (m as RegExpExecArray)[0].length;
    return (m as RegExpExecArray)[0];
  };
  const braced = (): unknown => {
    // A JSON value inside { }: find the matching brace outside strings.
    const start = ++i;
    let depth = 1;
    let inString = false;
    for (; i < source.length; i++) {
      const c = source[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) fail("Unclosed {");
    const raw = source.slice(start, i++);
    try {
      return JSON.parse(raw);
    } catch {
      return fail(`Expected JSON inside {${raw}}`);
    }
  };
  const element = (): JsxElement => {
    i++; // <
    const tag = name();
    const attrs: Attr[] = [];
    for (;;) {
      ws();
      if (source.startsWith("/>", i)) {
        i += 2;
        return { tag, attrs, children: [] };
      }
      if (source[i] === ">") {
        i++;
        break;
      }
      if (i >= source.length) fail(`Unclosed <${tag}>`);
      const attr = name();
      ws();
      if (source[i] !== "=") {
        attrs.push({ name: attr, value: true });
        continue;
      }
      i++;
      ws();
      if (source[i] === '"') {
        const end = source.indexOf('"', i + 1);
        if (end < 0) fail("Unclosed string");
        attrs.push({ name: attr, value: decode(source.slice(i + 1, end)) });
        i = end + 1;
      } else if (source[i] === "{") attrs.push({ name: attr, value: braced() });
      else fail(`Expected a value for ${attr}`);
    }
    const children = content(tag);
    return { tag, attrs, children };
  };
  const content = (closing: string | null): JsxChild[] => {
    const out: JsxChild[] = [];
    while (i < source.length) {
      if (source.startsWith("</", i)) {
        if (closing === null) fail("Unexpected closing tag");
        i += 2;
        const n = name();
        if (n !== closing) fail(`Expected </${closing}>, found </${n}>`);
        ws();
        if (source[i] !== ">") fail("Expected >");
        i++;
        return out;
      }
      if (source[i] === "<") out.push(element());
      else {
        const next = source.indexOf("<", i);
        const end = next < 0 ? source.length : next;
        out.push({ text: decode(source.slice(i, end)) });
        i = end;
      }
    }
    if (closing !== null) fail(`Unclosed <${closing}>`);
    return out;
  };
  const top = content(null);
  const elements: JsxElement[] = [];
  for (const c of top) {
    if ("tag" in c) elements.push(c);
    else if (c.text.trim())
      throw new JsxError("Text must be inside an element, e.g. <Text>…</Text>");
  }
  return elements;
}

const NODE_ATTRS = new Set([
  "id",
  "name",
  "tag",
  "href",
  "page",
  "newTab",
  "ariaLabel",
  "alt",
  "asset",
  "decorative",
  "fit",
  "set",
  "icon",
  "component",
  "hidden",
  // Printed by get_page_tree for information; set_animation changes it.
  "animation",
]);
const PROP_SET: ReadonlySet<string> = new Set(PROP_KEYS);

const varOr = (v: unknown): unknown =>
  typeof v === "string" && v.startsWith("$") ? { var: v.slice(1) } : v;

/** Turns shorthand values into model prop values; the ops validator checks the result. */
export function normalizeProp(key: PropKey, value: unknown): unknown {
  switch (key) {
    case "width":
    case "height":
      if (value === "fill" || value === "fit") return { type: value };
      if (typeof value === "number" || (typeof value === "string" && value.startsWith("$")))
        return { type: "fixed", value: varOr(value) };
      return value;
    case "padding": {
      if (typeof value === "number" || (typeof value === "string" && value.startsWith("$"))) {
        const v = varOr(value);
        return { top: v, right: v, bottom: v, left: v };
      }
      if (typeof value === "string") {
        const p = value
          .trim()
          .split(/\s+/)
          .map((s) => (s.startsWith("$") ? varOr(s) : Number(s)));
        const [t, r = t, b = t, l = r] = p;
        return { top: t, right: r, bottom: b, left: l };
      }
      return value;
    }
    case "fill":
      if (typeof value === "string") return { type: "solid", color: varOr(value) };
      return value;
    case "textColor":
    case "gap":
    case "rowGap":
    case "radius":
    case "font":
      return varOr(value);
    default:
      return value;
  }
}

function spansOf(children: JsxChild[], marks: Omit<TextSpan, "text"> = {}): TextSpan[] {
  const out: TextSpan[] = [];
  for (const c of children) {
    if ("text" in c) {
      const text = c.text.replace(/\s+/g, " ");
      if (text) out.push({ text, ...marks });
      continue;
    }
    if (c.tag === "br") {
      out.push({ text: "\n", ...marks });
      continue;
    }
    const m = { ...marks };
    if (c.tag === "b" || c.tag === "strong") m.bold = true;
    else if (c.tag === "i" || c.tag === "em") m.italic = true;
    else if (c.tag === "u") m.underline = true;
    else if (c.tag === "a") {
      const href = c.attrs.find((a) => a.name === "href")?.value;
      if (typeof href === "string") m.href = href;
    } else throw new JsxError(`<${c.tag}> can't be inside <Text>; use b, i, u, a or br`);
    out.push(...spansOf(c.children, m));
  }
  // Trim the outer whitespace of the whole text, not of each span.
  if (out.length) {
    const first = out[0] as TextSpan;
    const last = out[out.length - 1] as TextSpan;
    first.text = first.text.replace(/^\s+/, "");
    last.text = last.text.replace(/\s+$/, "");
  }
  return out.filter((s) => s.text.length > 0);
}

type BuildOptions = { doc: ProjectDocument; newId: () => string };

/**
 * Builds nodes from elements. Each element becomes one subtree (`[0]` its root, then its
 * descendants). Explicit ids are kept when free, so a model can refer to them later.
 */
export function buildNodes(elements: JsxElement[], opts: BuildOptions): Node[][] {
  const used = new Set(Object.keys(opts.doc.nodes));
  let count = 0;
  const idFor = (wanted: unknown) => {
    if (typeof wanted === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(wanted) && !used.has(wanted)) {
      used.add(wanted);
      return wanted;
    }
    if (wanted !== undefined && typeof wanted === "string" && used.has(wanted))
      throw new JsxError(`id "${wanted}" is already used; pick another or leave it out`);
    let id = opts.newId();
    while (used.has(id)) id = opts.newId();
    used.add(id);
    return id;
  };

  const build = (el: JsxElement, out: Node[]): string => {
    if (++count > JSX_MAX_NODES) throw new JsxError(`At most ${JSX_MAX_NODES} layers per call`);
    const fields: Record<string, unknown> = {};
    const style: Partial<Record<Breakpoint, Record<string, unknown>>> = { desktop: {} };
    for (const { name, value } of el.attrs) {
      const [bp, key] = name.includes(":")
        ? (name.split(":", 2) as [string, string])
        : ["desktop", name];
      if (!(BREAKPOINT_IDS as readonly string[]).includes(bp))
        throw new JsxError(`Unknown breakpoint "${bp}" in ${name}`);
      if (bp === "desktop" && NODE_ATTRS.has(key)) {
        fields[key] = value;
        continue;
      }
      if (!PROP_SET.has(key)) throw new JsxError(`Unknown attribute "${name}" on <${el.tag}>`);
      style[bp as Breakpoint] ??= {};
      (style[bp as Breakpoint] as Record<string, unknown>)[key] = normalizeProp(
        key as PropKey,
        value,
      );
    }
    const id = idFor(fields.id);
    const base = {
      id,
      name: typeof fields.name === "string" ? fields.name : "",
      style: style as Node["style"],
      ...(typeof fields.hidden === "string"
        ? {
            hidden: Object.fromEntries(
              fields.hidden
                .split(/[\s,]+/)
                .filter(Boolean)
                .map((b) => [b, true]),
            ),
          }
        : {}),
    };
    const kids = () => el.children.filter((c): c is JsxElement => "tag" in c);
    const container = (type: "frame" | "link", defaults: Props, tag: string) => {
      const props = style.desktop as Record<string, unknown>;
      for (const [k, v] of Object.entries(defaults)) if (!(k in props)) props[k] = v;
      const node = { ...base, type, tag: fields.tag ?? tag, children: [] as string[] };
      out.push(node as unknown as Node);
      if (el.children.some((c) => "text" in c && c.text.trim()))
        throw new JsxError(`Put text inside <Text>, not directly in <${el.tag}>`);
      node.children = kids().map((k) => build(k, out));
      return node;
    };
    switch (el.tag) {
      case "Frame":
      case "Stack":
        container("frame", { display: "stack", direction: "column" }, "div");
        break;
      case "Row":
        container("frame", { display: "stack", direction: "row" }, "div");
        break;
      case "Grid":
        container("frame", { display: "grid", gridColumns: 3 }, "div");
        break;
      case "Link":
      case "Button": {
        const node = container(
          "link",
          el.tag === "Button"
            ? { display: "stack", direction: "row", align: "center", justify: "center" }
            : { display: "stack", direction: "row" },
          "a",
        ) as unknown as Record<string, unknown>;
        node.target =
          typeof fields.page === "string"
            ? { type: "page", pageId: fields.page }
            : { type: "url", href: typeof fields.href === "string" ? fields.href : "#" };
        node.newTab = fields.newTab === true;
        if (typeof fields.ariaLabel === "string") node.ariaLabel = fields.ariaLabel;
        break;
      }
      case "Text":
        out.push({
          ...base,
          type: "text",
          tag: fields.tag ?? "p",
          content: spansOf(el.children),
        } as Node);
        break;
      case "Image":
        out.push({
          ...base,
          type: "image",
          tag: fields.tag ?? "img",
          assetId: typeof fields.asset === "string" ? fields.asset : null,
          alt: typeof fields.alt === "string" ? fields.alt : "",
          decorative: fields.decorative === true,
          fit: fields.fit ?? "fill",
        } as Node);
        break;
      case "Icon":
        out.push({
          ...base,
          type: "icon",
          tag: fields.tag ?? "span",
          set: fields.set ?? "lucide",
          icon: fields.icon,
        } as Node);
        break;
      case "Instance":
        out.push({
          ...base,
          type: "instance",
          tag: fields.tag ?? "div",
          componentId: fields.component,
          overrides: { variant: {}, props: {}, nodes: {} },
        } as Node);
        break;
      default:
        throw new JsxError(
          `Unknown element <${el.tag}>; use Stack, Row, Grid, Frame, Text, Image, Link, Button, Icon or Instance`,
        );
    }
    return id;
  };

  return elements.map((el) => {
    const out: Node[] = [];
    build(el, out);
    return out;
  });
}

const fmtValue = (v: unknown): string => {
  if (typeof v === "string") return `"${encodeAttr(v)}"`;
  if (typeof v === "object" && v !== null && "var" in v && Object.keys(v).length === 1)
    return `"$${(v as { var: string }).var}"`;
  return `{${JSON.stringify(v)}}`;
};

/** The shortest notation for a prop value that `normalizeProp` reads back to the same value. */
function shortProp(key: string, v: unknown): unknown {
  if (typeof v !== "object" || v === null) return v;
  const o = v as Record<string, unknown>;
  if ((key === "width" || key === "height") && typeof o.type === "string")
    return o.type === "fixed" ? o.value : o.type;
  if (key === "fill" && o.type === "solid") return o.color;
  if (key === "padding") {
    const { top: t, right: r, bottom: b, left: l } = o;
    if ([t, r, b, l].every((x) => typeof x === "number")) {
      if (t === r && r === b && b === l) return t;
      if (t === b && r === l) return `${t} ${r}`;
      return `${t} ${r} ${b} ${l}`;
    }
  }
  return v;
}

function textMarkup(spans: TextSpan[]): string {
  return spans
    .map((s) => {
      let t = s.text === "\n" ? "<br/>" : encodeText(s.text);
      if (s.underline) t = `<u>${t}</u>`;
      if (s.italic) t = `<i>${t}</i>`;
      if (s.bold) t = `<b>${t}</b>`;
      if (s.href) t = `<a href="${encodeAttr(s.href)}">${t}</a>`;
      return t;
    })
    .join("");
}

export type PrintOptions = { depth?: number; styles?: boolean };

/** Prints a subtree in the notation, two-space indented. `styles: false` prints structure only. */
export function printJsx(doc: ProjectDocument, rootId: string, opts: PrintOptions = {}): string {
  const lines: string[] = [];
  const maxDepth = opts.depth ?? Number.POSITIVE_INFINITY;
  const walk = (id: string, depth: number) => {
    const node = own(doc.nodes, id);
    const pad = "  ".repeat(depth);
    if (!node) return;
    const attrs: string[] = [`id="${node.id}"`];
    if (node.name) attrs.push(`name=${fmtValue(node.name)}`);
    let element: string;
    switch (node.type) {
      case "frame":
        element = "Frame";
        break;
      case "link":
        element = "Link";
        if (node.target.type === "url") attrs.push(`href=${fmtValue(node.target.href)}`);
        else attrs.push(`page="${node.target.pageId}"`);
        if (node.newTab) attrs.push("newTab");
        if (node.ariaLabel) attrs.push(`ariaLabel=${fmtValue(node.ariaLabel)}`);
        break;
      case "text":
        element = "Text";
        break;
      case "image":
        element = "Image";
        if (node.assetId) attrs.push(`asset="${node.assetId}"`);
        attrs.push(`alt=${fmtValue(node.alt)}`);
        if (node.decorative) attrs.push("decorative");
        if (node.fit !== "fill") attrs.push(`fit="${node.fit}"`);
        break;
      case "icon":
        element = "Icon";
        attrs.push(`set="${node.set}"`, `icon="${node.icon}"`);
        break;
      case "embed":
        element = "Embed";
        attrs.push(`source="${node.source.type}"`);
        break;
      case "instance":
        element = "Instance";
        attrs.push(`component="${node.componentId}"`);
        break;
    }
    attrs.splice(1, 0, `tag="${node.tag}"`);
    if (node.hidden) {
      const h = Object.entries(node.hidden)
        .filter(([, v]) => v)
        .map(([b]) => b);
      if (h.length) attrs.push(`hidden="${h.join(",")}"`);
    }
    if (opts.styles !== false) {
      for (const bp of BREAKPOINT_IDS) {
        const props = node.style[bp];
        if (!props) continue;
        for (const [k, v] of Object.entries(props)) {
          if (v === undefined) continue;
          const prefix = bp === "desktop" ? "" : `${bp}:`;
          attrs.push(v === true ? `${prefix}${k}` : `${prefix}${k}=${fmtValue(shortProp(k, v))}`);
        }
      }
    }
    if (node.animation) attrs.push(`animation=${fmtValue(node.animation.trigger)}`);
    const open = `${pad}<${element} ${attrs.join(" ")}`;
    if (node.type === "text") {
      lines.push(`${open}>${textMarkup(node.content)}</Text>`);
      return;
    }
    const kids = childrenOf(node);
    if (!kids.length) {
      lines.push(`${open} />`);
      return;
    }
    if (depth >= maxDepth) {
      lines.push(`${open}>`, `${pad}  {/* ${kids.length} children */}`, `${pad}</${element}>`);
      return;
    }
    lines.push(`${open}>`);
    for (const k of kids) walk(k, depth + 1);
    lines.push(`${pad}</${element}>`);
  };
  walk(rootId, 0);
  return lines.join("\n");
}
