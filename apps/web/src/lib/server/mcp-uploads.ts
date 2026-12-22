import "server-only";
/**
 * Images from MCP clients (P7-12, ARCHITECTURE §9, SECURITY "Uploads"). The MCP worker's
 * `prepare_image_upload` issues `/api/uploads/mcp/<token>` after checking the grant, the write
 * scope and the plan. Here the token is the only authorization, so everything it stands for is
 * checked again before a byte is read: the signature and expiry, the user's membership, the
 * project and whether the plan still lets it be edited. The token is then claimed
 * once in D1 (a replay, or two parallel requests, get one upload). The bytes go through the
 * editor upload's checks (`storeFile`: sniffing, SVG sanitizer, plan size and storage, hourly
 * cap), and the asset is committed to ProjectRoom as one transaction, so it is in `list_assets`
 * and usable in `insert_nodes` as soon as the reply arrives. Upload from a URL is not offered.
 */
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import { forWorkspace, workspacesRepo } from "@zerocanvas/db";
import type { Asset } from "@zerocanvas/model";
import { type RoomClaims, roomClaimsSchema, verifyMcpUploadToken } from "@zerocanvas/protocol";
import { ApiFailure, notFound } from "./api";
import { readCapped, storeFile } from "./assets";
import type { ServerContext } from "./context";

/** What the upload needs of ProjectRoom (the app's `PROJECT_ROOM` binding). */
export type UploadRoom = {
  agentTransaction(
    claims: RoomClaims,
    txId: string,
    ops: unknown[],
    summary?: string,
  ): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
};

export type McpUploadDeps = {
  server: Pick<ServerContext, "env" | "db">;
  /** ROOM_TOKEN_SECRET, which the MCP worker signs the URL with. */
  secret: string;
  room: (projectId: string) => UploadRoom;
  newId: () => string;
  now?: () => number;
};

const MAX_REMOVED = 20;
const MAX_REMOVED_CHARS = 60;

/** What the sanitizer removed, short enough for an agent's context: the names are the file's. */
function shortList(removed: string[]): string[] {
  const names = removed
    .slice(0, MAX_REMOVED)
    .map((n) => (n.length > MAX_REMOVED_CHARS ? `${n.slice(0, MAX_REMOVED_CHARS)}…` : n));
  const more = removed.length - names.length;
  return more > 0 ? [...names, `and ${more} more`] : names;
}

/** The new asset, and what was removed from it when it is an SVG. */
export async function receiveMcpUpload(
  deps: McpUploadDeps,
  token: string,
  request: Request,
): Promise<{ asset: Asset; removed: string[] }> {
  const now = deps.now?.() ?? Date.now();
  const verified = await verifyMcpUploadToken(token, deps.secret, now);
  if (!verified.ok)
    throw verified.reason === "expired"
      ? new ApiFailure(
          "UPLOAD_EXPIRED",
          "This upload URL has expired. Call prepare_image_upload again for a new one.",
          410,
        )
      : new ApiFailure("UPLOAD_REJECTED", "This upload URL isn't valid.", 403);
  const c = verified.claims;
  const { db } = deps.server;

  const membership = await workspacesRepo(db).membership(c.sub, c.ws);
  if (!membership)
    throw new ApiFailure("FORBIDDEN", "You are no longer a member of this workspace.", 403);
  const repos = forWorkspace(db, c.ws);
  const project = await repos.projects.get(c.pid);
  if (!project) throw notFound();
  const plan = planForWorkspace(membership.workspace);
  if (!(await repos.projects.isEditable(project.id, limitFor(plan, "projects"))))
    throw new ApiFailure(
      "PLAN_READ_ONLY",
      "This project is read-only on the workspace's current plan.",
      403,
    );

  // Claimed before the body is read, in one statement, so the URL works exactly once.
  const hour = new Date(c.iat * 1000).toISOString().slice(0, 13);
  if ((await repos.usage.incrementWithinLimit(hour, `mcp_upload:${c.jti}`, 1, 1)) === null)
    throw new ApiFailure(
      "UPLOAD_USED",
      "This upload URL was already used. Call prepare_image_upload again for a new one.",
      410,
    );

  const audit = (meta: Record<string, unknown>) =>
    repos.audit.record({
      actorUserId: c.sub,
      action: "mcp.upload",
      targetType: "project",
      targetId: project.id,
      meta,
    });
  try {
    const { asset, removed } = await storeFile(
      deps.server as ServerContext,
      repos,
      project.id,
      { ws: c.ws, sub: c.sub },
      c.name,
      await readCapped(request, c.max),
      deps.newId,
    );
    const iat = Math.floor(now / 1000);
    const claims: RoomClaims = {
      v: 1,
      sub: c.sub,
      ws: c.ws,
      pid: project.id,
      role: membership.role,
      plan,
      framework: project.framework,
      templateId: roomClaimsSchema.shape.templateId.catch("blank").parse(project.templateId),
      iat,
      exp: iat + 60,
    };
    const committed = await deps
      .room(project.id)
      .agentTransaction(
        claims,
        `mcp-upload-${c.jti}`,
        [{ op: "upsertAsset", asset }],
        `Added image ${asset.name} (MCP)`,
      );
    if (!committed.ok)
      throw new ApiFailure(
        "INTERNAL",
        `The image was stored but couldn't be added to the project: ${committed.error.message}`,
        500,
      );
    await audit({ ok: true, assetId: asset.id, mime: asset.mime, bytes: asset.bytes });
    return { asset, removed: shortList(removed) };
  } catch (e) {
    await audit({ ok: false, code: e instanceof ApiFailure ? e.code : "INTERNAL" });
    throw e;
  }
}
