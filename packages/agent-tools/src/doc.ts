/** Small document lookups the tools share. */
import { childrenOf, type Node, own, type Page, type ProjectDocument } from "@zerocanvas/model";
import { parentsOf } from "@zerocanvas/ops";
import { ToolError } from "./tool.ts";

export { parentsOf } from "@zerocanvas/ops";

/** The page whose body contains the node, or null for component layers. */
export function pageOfNode(
  doc: ProjectDocument,
  id: string,
  parents = parentsOf(doc),
): Page | null {
  let cur = id;
  for (let guard = 0; guard < 10_000; guard++) {
    const page = doc.pages.find((p) => p.root === cur);
    if (page) return page;
    const up = parents.get(cur);
    if (!up) return null;
    cur = up;
  }
  return null;
}

export function nodeOrFail(doc: ProjectDocument, id: string): Node {
  const node = own(doc.nodes, id);
  if (!node) throw new ToolError(`No layer with id "${id}". Use find_nodes or get_page_tree.`);
  return node;
}

export function pageOrFail(doc: ProjectDocument, id: string | undefined): Page {
  const page = id ? doc.pages.find((p) => p.id === id) : doc.pages[0];
  if (!page) throw new ToolError(`No page with id "${id}". Use list_pages.`);
  return page;
}

/** Every id in the subtree, root first. */
export function subtreeIds(doc: ProjectDocument, id: string): string[] {
  const out: string[] = [];
  const walk = (n: string) => {
    const node = own(doc.nodes, n);
    if (!node) return;
    out.push(n);
    for (const c of childrenOf(node)) walk(c);
  };
  walk(id);
  return out;
}

export function plainText(node: Node): string {
  return node.type === "text" ? node.content.map((s) => s.text).join("") : "";
}

export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
