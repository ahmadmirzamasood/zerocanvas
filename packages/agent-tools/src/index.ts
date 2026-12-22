/**
 * Tool schemas and handlers used by the MCP Worker through the tools Worker (ARCHITECTURE §9).
 * Agents get read, design and verify tools only. There is deliberately no tool for
 * publishing, GitHub, Vercel, billing, deleting projects or inviting people, and code is
 * read-only (`read_code_file`): every change is a design op.
 */
import { z } from "zod";
import { getDesignContextTool } from "./design-context.ts";
import { DESIGN_TOOLS } from "./design-tools.ts";
import { getPreviewLinkTool } from "./preview-link.ts";
import { READ_TOOLS } from "./read-tools.ts";
import type { AgentTool, ToolContext, ToolResult } from "./tool.ts";
import { VERIFY_TOOLS } from "./verify-tools.ts";

export const packageName = "@zerocanvas/agent-tools" as const;
export * from "./design-context.ts";
export * from "./design-tools.ts";
export * from "./doc.ts";
export * from "./jsx.ts";
export * from "./preview-link.ts";
export * from "./read-tools.ts";
export * from "./set-animation.ts";
export * from "./tool.ts";
export * from "./verify-tools.ts";

export const TOOLS: readonly AgentTool[] = [
  getDesignContextTool,
  ...READ_TOOLS,
  ...DESIGN_TOOLS,
  ...VERIFY_TOOLS,
  getPreviewLinkTool,
];
export const TOOL_NAMES: readonly string[] = TOOLS.map((t) => t.name);

/** Capabilities agents and MCP clients never get (SECURITY: agent and MCP rows). */
export const FORBIDDEN_CAPABILITIES = [
  "publish",
  "github",
  "vercel",
  "billing",
  "delete_project",
  "invite",
  "write_code",
  "network",
  "shell",
] as const;

export function toolByName(name: string): AgentTool | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** The JSON Schema of a tool's input, for the Anthropic API and MCP `tools/list`. */
export function toolJsonSchema(tool: AgentTool): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.input, { target: "draft-2020-12", unrepresentable: "any" });
  const { $schema: _, ...rest } = schema as Record<string, unknown>;
  return rest;
}

/** Runs a tool by name; unknown tools are an error result, never a throw. */
export async function runTool(name: string, ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const tool = toolByName(name);
  if (!tool) return { isError: true, text: `There is no tool named "${name}".` };
  return tool.run(ctx, input);
}
