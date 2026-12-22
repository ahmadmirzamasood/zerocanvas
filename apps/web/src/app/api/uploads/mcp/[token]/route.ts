import { uuidv7 } from "@zerocanvas/db";
import { ApiFailure, apiError, json } from "@/lib/server/api";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { receiveMcpUpload, type UploadRoom } from "@/lib/server/mcp-uploads";

export const dynamic = "force-dynamic";

/**
 * An MCP client's one-time image upload (P7-12): the raw file is the body of a PUT or POST and
 * the token in the path is the authorization (issued by `prepare_image_upload`, 5 minutes, one
 * use). No cookies are involved, so there is nothing for CSRF to ride on.
 */
async function upload(request: Request, route: { params: Promise<{ token: string }> }) {
  try {
    const server = await getServerContext();
    const config = mcpEnv(server.env as unknown as Record<string, unknown>);
    if (!config) return apiError("NOT_FOUND", "MCP isn't set up here.", 404);
    const rooms = server.env.PROJECT_ROOM as unknown as {
      getByName(name: string): UploadRoom;
    };
    const { token } = await route.params;
    const { asset, removed } = await receiveMcpUpload(
      {
        server,
        secret: config.ROOM_TOKEN_SECRET,
        room: (projectId) => rooms.getByName(projectId),
        newId: () => uuidv7(),
      },
      token,
      request,
    );
    return json(
      {
        asset: {
          id: asset.id,
          name: asset.name,
          mime: asset.mime,
          width: asset.width,
          height: asset.height,
          bytes: asset.bytes,
        },
        // Only an SVG has anything removed.
        ...(removed.length ? { removed } : {}),
        next: `Use <Image asset="${asset.id}" alt="…" /> in insert_nodes.`,
      },
      201,
    );
  } catch (e) {
    if (e instanceof ApiFailure) return apiError(e.code, e.message, e.status, e.details);
    console.error("mcp upload failed", e instanceof Error ? e.message : "unknown error");
    return apiError("INTERNAL", "The upload failed. Try again.", 500);
  }
}

export const PUT = upload;
export const POST = upload;
