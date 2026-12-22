import "server-only";
import type { WorkspaceContext } from "@zerocanvas/auth";
import { type Db, forWorkspace } from "@zerocanvas/db";
import type { ProjectDocument } from "@zerocanvas/model";
import { type RoomClaims, roomClaimsSchema } from "@zerocanvas/protocol";
import type { AccountDeps } from "./account";
import { jobQueue } from "./jobs";
import { listMcpConnections, revokeMcpConnection } from "./mcp-connections";

type RoomStub = {
  purge(): Promise<void>;
  exportDocument(claims: RoomClaims): Promise<ProjectDocument | null>;
};

/** Account deletion and export reach these bindings; account.ts only sees the interface. */
export function accountDeps(ctx: WorkspaceContext, env: CloudflareEnv, db: Db): AccountDeps {
  const rooms = env.PROJECT_ROOM as unknown as { getByName(name: string): RoomStub };
  const vars = env as unknown as Record<string, unknown>;
  return {
    db,
    kv: { delete: (key) => env.CONFIG.delete(key) },
    rooms: {
      purge: (projectId) => rooms.getByName(projectId).purge(),
      document(project, workspaceId) {
        const now = Math.floor(Date.now() / 1000);
        const templateId = roomClaimsSchema.shape.templateId.safeParse(project.templateId);
        return rooms.getByName(project.id).exportDocument({
          v: 1,
          iat: now,
          exp: now + 60,
          sub: ctx.user.id,
          ws: workspaceId,
          pid: project.id,
          role: "owner",
          // Not used to read a document; required by the claims shape.
          plan: "free",
          framework: project.framework,
          templateId: templateId.success ? templateId.data : "blank",
          ev: ctx.user.emailVerified === true,
        });
      },
    },
    async revokeMcp(workspaceId) {
      const scoped: WorkspaceContext = {
        ...ctx,
        workspace: { ...ctx.workspace, id: workspaceId },
        repos: forWorkspace(db, workspaceId),
      };
      for (const c of await listMcpConnections(scoped, vars))
        await revokeMcpConnection(scoped, vars, c.id);
    },
    queue: jobQueue(env),
  };
}
