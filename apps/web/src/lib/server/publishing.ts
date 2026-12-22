import "server-only";
/** Shared by publishing to GitHub (P9-4) and Vercel (P9-5). */
import type { Publish, WorkspaceRepos } from "@zerocanvas/db";
import { type PublishRun, publishErrorMessage } from "@zerocanvas/protocol";

type Service = "github" | "vercel";

export const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
export const random = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

export const redirect = (location: string, cookie: string) =>
  new Response(null, {
    status: 302,
    headers: { location, "set-cookie": cookie, "cache-control": "no-store" },
  });

const cookieName = (secure: boolean, service: Service) => `${secure ? "__Host-" : ""}zc-${service}`;

/** The state, PKCE verifier and project of a connection being made, in a cookie only we read. */
export function pending(
  request: Request,
  appUrl: string,
  service: Service,
): [string, string, string] | null {
  const name = cookieName(appUrl.startsWith("https:"), service);
  const value = (request.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .split(".");
  return value?.length === 3 ? (value as [string, string, string]) : null;
}

export function cookie(appUrl: string, service: Service, value: string, maxAge: number) {
  const secure = appUrl.startsWith("https:");
  return `${cookieName(secure, service)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function runView(repos: WorkspaceRepos, run: Publish): PublishRun {
  if (run.status === "done")
    return { state: "done", url: String(run.last?.url ?? ""), at: run.updatedAt.toISOString() };
  if (run.status === "failed" || repos.publishes.isDead(run))
    return { state: "failed", message: publishErrorMessage(run.error), movedTo: run.movedTo };
  return { state: "running" };
}
