import { reviewInput } from "@zerocanvas/protocol";
import { ZodError } from "zod";
import { ApiFailure, apiError, json, readJson } from "@/lib/server/api";
import { commentNotifier } from "@/lib/server/comment-notifier";
import { getServerContext } from "@/lib/server/context";
import { reviewSite } from "@/lib/server/review";

export const dynamic = "force-dynamic";

/** Any site may call this, and it never sees a session: browsers send no cookies to `*`. */
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });

/** Feedback from a visitor of a temporary link (P9-3). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ host: string }> },
): Promise<Response> {
  let res: Response;
  try {
    const input = reviewInput.parse(await readJson(request));
    const { db, env } = await getServerContext();
    const deps = { db, kv: env.CONFIG, files: env.FILES, notifier: await commentNotifier() };
    await reviewSite(deps, (await params).host, input);
    res = json({}, 201);
  } catch (e) {
    if (e instanceof ApiFailure) res = apiError(e.code, e.message, e.status);
    else if (e instanceof ZodError)
      res = apiError("INVALID_INPUT", e.issues[0]?.message ?? "Check the form.", 400);
    else {
      console.error("review error", e instanceof Error ? e.name : "unknown");
      res = apiError("INTERNAL", "Something went wrong on our side. Try again.", 500);
    }
  }
  for (const [name, value] of Object.entries(CORS)) res.headers.set(name, value);
  return res;
}
