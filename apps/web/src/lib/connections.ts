import type { McpConnectionView } from "@zerocanvas/protocol";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Which projects an MCP connection reaches, for Settings → Connections: by name where the grant
 * recorded its project ids, else the count older grants kept. Projects deleted since are counted.
 */
export function describeProjects(
  c: Pick<McpConnectionView, "projects" | "projectNames">,
): string | null {
  if (c.projectNames === null) return c.projects === null ? null : plural(c.projects, "project");
  const gone = Math.max(0, (c.projects ?? c.projectNames.length) - c.projectNames.length);
  const names = c.projectNames.join(", ");
  if (gone === 0) return names || "No projects";
  const deleted = plural(gone, "deleted project");
  return names ? `${names} and ${deleted}` : deleted;
}
