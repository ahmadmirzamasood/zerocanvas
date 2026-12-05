import { securityContact, securityTxt } from "@/lib/security-txt";
import { getServerContext } from "@/lib/server/context";

export const dynamic = "force-dynamic";

export async function GET() {
  const { env, authEnv } = await getServerContext();
  const body = securityTxt({
    appUrl: authEnv.BETTER_AUTH_URL,
    contact: securityContact(
      (env as unknown as Record<string, unknown>).ZEROCANVAS_SECURITY_CONTACT,
    ),
    now: new Date(),
  });
  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
