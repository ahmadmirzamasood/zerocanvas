import "server-only";
import type { WorkspaceContext } from "@zerocanvas/auth";
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import { roomClaimsSchema, signRoomToken } from "@zerocanvas/protocol";
import { z } from "zod";
import { ApiFailure, notFound } from "./api";
import { parseProjectId } from "./projects";

const roomEnvSchema = z.object({
  ZEROCANVAS_ENV: z.enum(["local", "staging", "production"]),
  ROOM_TOKEN_SECRET: z.string().min(32),
  ZEROCANVAS_REALTIME_URL: z.url(),
  /** The tools worker (`workers/agent`): image and code exports. Room tokens authorize them. */
  ZEROCANVAS_AGENT_URL: z.url().optional(),
});

/** The realtime config, or a typed 500 that never echoes the values. */
function roomEnv(env: Record<string, unknown>) {
  const parsed = roomEnvSchema.safeParse(env);
  const ok =
    parsed.success &&
    (parsed.data.ZEROCANVAS_ENV === "local" ||
      parsed.data.ZEROCANVAS_REALTIME_URL.startsWith("wss://"));
  if (!ok || !parsed.success) {
    throw new ApiFailure("INTERNAL", "Live editing isn't configured on this server.", 500);
  }
  return parsed.data;
}

/**
 * Issues a 5-minute room token for a project the caller's workspace owns (ARCHITECTURE §7).
 * Unknown, deleted and other workspaces' projects are all 404.
 */
export async function issueRoomToken(
  ctx: WorkspaceContext,
  env: Record<string, unknown>,
  id: string,
) {
  const config = roomEnv(env);
  const project = await ctx.repos.projects.get(parseProjectId(id));
  if (!project) throw notFound();
  const templateId = roomClaimsSchema.shape.templateId.safeParse(project.templateId);
  const plan = planForWorkspace(ctx.workspace);
  // Projects past the plan's count after a downgrade open read-only (BILLING §4): the room and
  // MCP refuse a viewer's changes, so the editor's lock isn't the only check.
  const editable = await ctx.repos.projects.isEditable(project.id, limitFor(plan, "projects"));
  const { token, expiresAt } = await signRoomToken(
    {
      sub: ctx.user.id,
      ws: ctx.workspace.id,
      pid: project.id,
      role: editable ? ctx.role : "viewer",
      plan,
      framework: project.framework,
      templateId: templateId.success ? templateId.data : "blank",
      ev: ctx.user.emailVerified === true,
    },
    config.ROOM_TOKEN_SECRET,
  );
  return {
    token,
    expiresAt: new Date(expiresAt).toISOString(),
    url: new URL(`/rooms/${project.id}`, config.ZEROCANVAS_REALTIME_URL).toString(),
  };
}

/**
 * An HTTP endpoint on the tools worker (`workers/agent`), or null where it isn't configured.
 * Deployed servers only talk to it over TLS (the configured URL is `wss://`).
 */
export function toolsWorkerUrl(env: Record<string, unknown>, path: string): URL | null {
  const config = roomEnv(env);
  const base = config.ZEROCANVAS_AGENT_URL;
  if (!base || (config.ZEROCANVAS_ENV !== "local" && !base.startsWith("wss://"))) return null;
  return new URL(path, base.replace(/^ws/, "http"));
}
