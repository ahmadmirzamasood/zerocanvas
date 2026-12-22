import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../client.ts";
import { mcpGrantProjects } from "../schema/index.ts";

/**
 * Projects MCP connections created themselves (P7-13), for one workspace. Every statement filters
 * on `workspaceId`, so a grant id from another workspace finds nothing. Rows are added by
 * `projects.createWithinLimit`, in the same batch as the project.
 */
export function mcpGrantsRepo(db: Db, workspaceId: string) {
  const ofGrant = (grantId: string) =>
    and(eq(mcpGrantProjects.workspaceId, workspaceId), eq(mcpGrantProjects.grantId, grantId));
  return {
    /** Ids of the projects this connection created, oldest first (deleted ones may be included). */
    async projectIds(grantId: string): Promise<string[]> {
      const rows = await db
        .select({ id: mcpGrantProjects.projectId })
        .from(mcpGrantProjects)
        .where(ofGrant(grantId))
        .orderBy(asc(mcpGrantProjects.createdAt), asc(mcpGrantProjects.projectId));
      return rows.map((r) => r.id);
    },

    /** Forgets a revoked connection's projects. The projects themselves stay. */
    async removeGrant(grantId: string): Promise<void> {
      await db.delete(mcpGrantProjects).where(ofGrant(grantId));
    },
  };
}
