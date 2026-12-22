/**
 * `AgentTools`: one tool call at a time over RPC, for the MCP Worker (P7-6). It runs the shared
 * tools with the compiler and screenshot context, and commits a write call's ops to
 * ProjectRoom as one transaction. Callers (only ZeroCanvas workers hold the service
 * binding) pass room claims they have already authorized; the room checks them again.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { type Screenshot, toolByName, untrusted } from "@zerocanvas/agent-tools";
import { PLANS } from "@zerocanvas/billing";
import type { ProjectDocument } from "@zerocanvas/model";
import { applyTransaction } from "@zerocanvas/ops";
import type { RoomClaims } from "@zerocanvas/protocol";

export type ToolCallResult = {
  text: string;
  isError: boolean;
  image?: Screenshot;
  /** Ops committed to the project (write tools). */
  changes: number;
  nodeIds: string[];
};

type RoomRpc = {
  agentDocument(claims: RoomClaims): Promise<ProjectDocument>;
  agentTransaction(
    claims: RoomClaims,
    txId: string,
    ops: unknown[],
    summary?: string,
  ): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  agentNotify(claims: RoomClaims, topic: "comments"): Promise<void>;
};

const fail = (text: string): ToolCallResult => ({ text, isError: true, changes: 0, nodeIds: [] });

export class AgentTools extends WorkerEntrypoint<Env> {
  /** Comments changed outside the document (MCP comment tools, P7-11): editors refetch. */
  async notifyComments(claims: RoomClaims): Promise<void> {
    const room = this.env.PROJECT_ROOM.getByName(claims.pid) as unknown as RoomRpc;
    await room.agentNotify(claims, "comments");
  }

  async callTool(
    claims: RoomClaims,
    name: string,
    input: unknown,
    opts: { allowWrite: boolean; txId: string; projectName?: string; projectUrl?: string },
  ): Promise<ToolCallResult> {
    const tool = toolByName(name);
    if (!tool) return fail(`There is no tool named "${name}".`);
    if (tool.kind === "write" && (!opts.allowWrite || claims.role === "viewer"))
      return fail("This connection can read the project but not change it.");
    const room = this.env.PROJECT_ROOM.getByName(claims.pid) as unknown as RoomRpc;
    const doc = await room.agentDocument(claims);
    const context = (await import("./tools-context.ts")).toolContext(this.env, claims)(doc);
    // The name (in D1) and the app's address are the caller's to know: get_design_context shows
    // the one, get_preview_link the other.
    const named = {
      ...(opts.projectName === undefined ? {} : { projectName: opts.projectName }),
      ...(opts.projectUrl === undefined ? {} : { projectUrl: opts.projectUrl }),
    };
    const out = await tool.run({ ...context, ...named, doc }, input);
    if (out.isError) return fail(out.text);
    let changes = 0;
    if (out.ops?.length) {
      const applied = applyTransaction(doc, out.ops, PLANS[claims.plan].limits);
      if (!applied.ok) return fail(`Not applied: ${applied.error.message}`);
      const committed = await room.agentTransaction(
        claims,
        opts.txId,
        applied.ops,
        `${tool.name} (MCP)`,
      );
      if (!committed.ok) return fail(`Not applied: ${committed.error.message}`);
      changes = applied.ops.length;
    }
    return {
      text: tool.kind === "write" ? out.text : untrusted(out.text),
      isError: false,
      ...(out.image ? { image: out.image } : {}),
      changes,
      nodeIds: out.nodeIds ?? [],
    };
  }
}
