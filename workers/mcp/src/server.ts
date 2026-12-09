/**
 * The MCP server (PRD F24, ARCHITECTURE §9): the agent tools, each taking a `projectId`, plus
 * `list_projects`, the skill tools `list_skills` and `get_skill` (P7-8) and `prepare_image_upload` (P7-12). Every call is checked against the grant (workspace,
 * projects, scopes) and the workspace's membership, metered, and — for write tools — audit-logged.
 * The tools themselves run in the agent worker (`AgentTools`), which commits writes to ProjectRoom.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { TOOLS } from "@zerocanvas/agent-tools";
import { limitFor, planForWorkspace } from "@zerocanvas/billing";
import { createDb, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import type { McpGrantProps, RoomClaims } from "@zerocanvas/protocol";
import { z } from "zod";
import { meterMcpCall } from "./meter.ts";
import { getSkillText, listSkillsText } from "./skills.ts";
import {
  issueMcpUpload,
  PREPARE_IMAGE_UPLOAD,
  prepareImageUploadDescription,
  prepareImageUploadInput,
  uploadRefusal,
} from "./uploads.ts";

export type ToolCallResult = {
  text: string;
  isError: boolean;
  image?: { mediaType: string; data: string };
  changes: number;
};

export type AgentToolsRpc = {
  callTool(
    claims: Omit<RoomClaims, "v" | "iat" | "exp"> & { v: 1; iat: number; exp: number },
    name: string,
    input: unknown,
    opts: { allowWrite: boolean; txId: string; projectName?: string },
  ): Promise<ToolCallResult>;
};

export type McpContext = {
  env: {
    DB: D1Database;
    AGENT: AgentToolsRpc;
    /** Signs image upload URLs the app accepts (P7-12). */
    ROOM_TOKEN_SECRET: string;
    ZEROCANVAS_APP_URL: string;
  };
  props: McpGrantProps;
  clientId: string;
};

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const error = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** Tools that remove something; MCP clients may confirm them with the user first. */
const DESTRUCTIVE: ReadonlySet<string> = new Set([
  "delete_nodes",
  "delete_variables",
  "delete_component",
]);

const projectId = z.string().min(1).max(64).describe("Project id from list_projects");

export function createZeroCanvasServer(ctx: McpContext): McpServer {
  const server = new McpServer({ name: "zerocanvas", version: "1.0.0" });
  const db = createDb(ctx.env.DB as unknown as Parameters<typeof createDb>[0]);
  const { props } = ctx;

  /** The grant still holds: the user is still a member and the project is one they granted. */
  async function access(pid: string | null) {
    const membership = await workspacesRepo(db).membership(props.userId, props.workspaceId);
    if (!membership)
      return { ok: false as const, message: "This connection's workspace is no longer yours." };
    const repos = forWorkspace(db, props.workspaceId);
    const plan = planForWorkspace(membership.workspace);
    if (pid === null) return { ok: true as const, repos, plan, membership, project: null };
    if (!props.projectIds.includes(pid))
      return {
        ok: false as const,
        message: `Project ${pid} isn't shared with this connection. Use list_projects.`,
      };
    const project = await repos.projects.get(pid);
    if (!project)
      return { ok: false as const, message: `Project ${pid} doesn't exist or was deleted.` };
    // Over the plan's project count after a downgrade: readable, not editable (BILLING §4).
    const editable = await repos.projects.isEditable(project.id, limitFor(plan, "projects"));
    return { ok: true as const, repos, plan, membership, project, editable };
  }

  server.registerTool(
    "list_projects",
    {
      description: "Projects this connection may read (and change, with the write scope).",
      inputSchema: z.object({}),
    },
    async () => {
      const a = await access(null);
      if (!a.ok) return error(a.message);
      const metered = await meterMcpCall(a.repos.usage, {
        plan: a.plan,
        clientId: ctx.clientId,
        tool: "list_projects",
      });
      if (!metered.ok) return error(metered.message);
      const rows = [];
      for (const pid of props.projectIds) {
        const p = await a.repos.projects.get(pid);
        if (p) rows.push(`[${p.id}] ${JSON.stringify(p.name)} ${p.framework}`);
      }
      const scopes = props.scopes.includes("write") ? "read and write" : "read only";
      return {
        content: [
          { type: "text", text: `${rows.join("\n") || "No projects."}\nAccess: ${scopes}.` },
        ],
      };
    },
  );

  /** Access with no project, then one metered call: what the project-free tools share. */
  async function meteredAccess(tool: string) {
    const a = await access(null);
    if (!a.ok) return a;
    const metered = await meterMcpCall(a.repos.usage, {
      plan: a.plan,
      clientId: ctx.clientId,
      tool,
    });
    if (!metered.ok) return { ok: false as const, message: metered.message };
    return { ...a, userSkills: limitFor(a.plan, "customSkills") > 0 };
  }

  server.registerTool(
    "list_skills",
    {
      description:
        "Design skills (built-in packs such as Landing page or Accessibility review, and on Pro this workspace's own skills). Call get_skill to load one before a task it fits.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const a = await meteredAccess("list_skills");
      if (!a.ok) return error(a.message);
      const rows = a.userSkills ? await a.repos.skills.list() : [];
      return { content: [{ type: "text", text: listSkillsText(rows, a.userSkills) }] };
    },
  );

  server.registerTool(
    "get_skill",
    {
      description:
        "One skill's guidance (and starter variables, if it has any), by id from list_skills.",
      inputSchema: z.object({
        skillId: z
          .string()
          .min(1)
          .max(80)
          .describe('Skill id from list_skills, e.g. "landing-page"'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ skillId }: { skillId: string }) => {
      const a = await meteredAccess("get_skill");
      if (!a.ok) return error(a.message);
      let out = getSkillText(skillId, a.userSkills);
      if (!out.ok && out.needsUserRow !== undefined)
        out = getSkillText(skillId, a.userSkills, await a.repos.skills.get(out.needsUserRow));
      if (!out.ok) return error(out.message);
      return { content: [{ type: "text", text: out.text }] };
    },
  );

  server.registerTool(
    PREPARE_IMAGE_UPLOAD,
    {
      description: prepareImageUploadDescription,
      inputSchema: prepareImageUploadInput.extend({ projectId }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args: { projectId: string; fileName: string; bytes: number }) => {
      const a = await access(args.projectId);
      if (!a.ok || !a.project) return error(a.ok ? "Project not found." : a.message);
      if (!a.editable)
        return error(
          "This project is read-only on the workspace's current plan. Upgrade, or delete a newer project, to edit it.",
        );
      if (!props.scopes.includes("write"))
        return error("This connection is read-only. Reconnect and allow changes to add images.");
      const metered = await meterMcpCall(a.repos.usage, {
        plan: a.plan,
        clientId: ctx.clientId,
        tool: PREPARE_IMAGE_UPLOAD,
      });
      if (!metered.ok) return error(metered.message);
      const refused = await uploadRefusal(a.plan, a.repos.assets, args.bytes);
      const issued = refused
        ? null
        : await issueMcpUpload({
            plan: a.plan,
            userId: props.userId,
            workspaceId: props.workspaceId,
            projectId: a.project.id,
            fileName: args.fileName,
            appUrl: ctx.env.ZEROCANVAS_APP_URL,
            secret: ctx.env.ROOM_TOKEN_SECRET,
          });
      await a.repos.audit.record({
        actorUserId: props.userId,
        action: "mcp.write",
        targetType: "project",
        targetId: a.project.id,
        meta: {
          tool: PREPARE_IMAGE_UPLOAD,
          client: ctx.clientId.slice(0, 200),
          ok: issued !== null,
          changes: 0,
          bytes: args.bytes,
        },
      });
      if (!issued) return error(refused ?? "The upload couldn't start.");
      return { content: [{ type: "text" as const, text: issued.text }] };
    },
  );

  for (const tool of TOOLS) {
    const write = tool.kind === "write";
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input.extend({ projectId }),
        annotations: { readOnlyHint: !write, destructiveHint: DESTRUCTIVE.has(tool.name) },
      },
      async (args: Record<string, unknown>) => {
        const { projectId: pid, ...input } = args as { projectId: string } & Record<
          string,
          unknown
        >;
        const a = await access(pid);
        if (!a.ok || !a.project) return error(a.ok ? "Project not found." : a.message);
        if (write && !a.editable)
          return error(
            "This project is read-only on the workspace's current plan. Upgrade, or delete a newer project, to edit it.",
          );
        if (write && !props.scopes.includes("write"))
          return error(
            "This connection is read-only. Reconnect and allow changes to edit the design.",
          );
        const metered = await meterMcpCall(a.repos.usage, {
          plan: a.plan,
          clientId: ctx.clientId,
          tool: tool.name,
        });
        if (!metered.ok) return error(metered.message);
        const txId = `mcp-${crypto.randomUUID()}`;
        const now = Math.floor(Date.now() / 1000);
        const result = await ctx.env.AGENT.callTool(
          {
            v: 1,
            sub: props.userId,
            ws: props.workspaceId,
            pid: a.project.id,
            role: a.editable ? a.membership.role : "viewer",
            plan: a.plan,
            framework: a.project.framework,
            templateId:
              (["blank", "landing", "portfolio", "saas"] as const).find(
                (t) => t === a.project?.templateId,
              ) ?? "blank",
            iat: now,
            exp: now + 300,
          },
          tool.name,
          input,
          { allowWrite: props.scopes.includes("write"), txId, projectName: a.project.name },
        );
        if (write)
          await a.repos.audit.record({
            actorUserId: props.userId,
            action: "mcp.write",
            targetType: "project",
            targetId: a.project.id,
            meta: {
              tool: tool.name,
              client: ctx.clientId.slice(0, 200),
              ok: !result.isError,
              changes: result.changes,
              txId,
            },
          });
        const content: Content[] = [{ type: "text", text: result.text }];
        if (result.image)
          content.unshift({
            type: "image",
            data: result.image.data,
            mimeType: result.image.mediaType,
          });
        return { content, isError: result.isError };
      },
    );
  }
  return server;
}
