/**
 * Duplicate layers (editor Mod+D and the `duplicate_nodes` agent tool, P7-10). Each layer is
 * copied with its subtree under fresh ids and inserted right after its original, one
 * `insertNodes` op per copy, so the whole duplicate is one transaction and one undo step.
 *
 * Copies are deep clones apart from ids and `children`, so instances (component id, variant,
 * prop and layer overrides keyed by *component* layer ids), variable bindings in styles and
 * animations come along unchanged. Nothing else in a node points at a page layer id.
 */
import { childrenOf, type Node, own, type ProjectDocument } from "@zerocanvas/model";
import type { Op } from "./ops.ts";

/** Child id → parent id for every layer that has a parent (page and component roots don't). */
export function parentsOf(doc: ProjectDocument): Map<string, string> {
  const parents = new Map<string, string>();
  for (const node of Object.values(doc.nodes))
    for (const child of childrenOf(node)) parents.set(child, node.id);
  return parents;
}

/**
 * Ids that are roots, unknown, repeated, or inside another listed layer (already copied with
 * it) are skipped. `copies[i]` is the copy's root id, in the order the ids were given.
 */
export function duplicateOps(
  doc: ProjectDocument,
  parents: ReadonlyMap<string, string>,
  ids: readonly string[],
  newId: () => string,
): { ops: Op[]; copies: string[] } {
  const wanted = new Set(ids);
  const insideWanted = (id: string) => {
    for (let p = parents.get(id); p; p = parents.get(p)) if (wanted.has(p)) return true;
    return false;
  };
  const ops: Op[] = [];
  const copies: string[] = [];
  // Children as the ops so far leave them, so a copy's index is right whatever the id order.
  const current = new Map<string, string[]>();
  const done = new Set<string>();
  for (const id of ids) {
    if (done.has(id) || !own(doc.nodes, id) || insideWanted(id)) continue;
    const parentId = parents.get(id);
    const parent = parentId ? own(doc.nodes, parentId) : undefined;
    if (!parentId || !parent || !("children" in parent)) continue;
    done.add(id);
    const nodes: Node[] = [];
    const walk = (nid: string): string | undefined => {
      const n = own(doc.nodes, nid);
      if (!n) return undefined;
      const copy = structuredClone(n) as Node;
      copy.id = newId();
      nodes.push(copy);
      if ("children" in copy) {
        const kids = copy.children;
        copy.children = [];
        for (const k of kids) {
          const c = walk(k);
          if (c) copy.children.push(c);
        }
      }
      return copy.id;
    };
    const root = walk(id) as string;
    const siblings = current.get(parentId) ?? [...parent.children];
    current.set(parentId, siblings);
    const index = siblings.indexOf(id) + 1;
    siblings.splice(index, 0, root);
    ops.push({ op: "insertNodes", parentId, index, nodes });
    copies.push(root);
  }
  return { ops, copies };
}
