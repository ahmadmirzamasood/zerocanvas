import "server-only";
import { z } from "zod";

const mcpEnvSchema = z.object({
  ROOM_TOKEN_SECRET: z.string().min(32),
  /** The MCP worker (P7-6), e.g. https://mcp.zerocanvas.app; http only locally. */
  ZEROCANVAS_MCP_URL: z.url(),
  ZEROCANVAS_ENV: z.enum(["local", "staging", "production"]),
});

/** The MCP consent config, or null where the MCP server isn't set up. */
export function mcpEnv(env: Record<string, unknown>) {
  const parsed = mcpEnvSchema.safeParse(env);
  if (!parsed.success) return null;
  if (
    parsed.data.ZEROCANVAS_ENV !== "local" &&
    !parsed.data.ZEROCANVAS_MCP_URL.startsWith("https://")
  )
    return null;
  return parsed.data;
}
