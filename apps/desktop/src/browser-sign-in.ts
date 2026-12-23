/**
 * Signs in through the user's own browser (P11-21, RFC 8252). Opens the ZeroCanvas sign-in page
 * there, directly or from an emailed link, and waits on a short-lived `127.0.0.1` listener for the
 * one-time code.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DESKTOP_LOOPBACK_HOST,
  DESKTOP_SIGN_IN_CALLBACK_PATH,
  DESKTOP_SIGN_IN_PATH,
  type DesktopSignInProvider,
  type DesktopSignInRequest,
  type DesktopSignInResult,
  desktopSignInResultSchema,
} from "@zerocanvas/protocol";

type WaitOptions = {
  /** Stops waiting, for example when the user starts again. */
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type BrowserSignInOptions = WaitOptions & {
  appOrigin: string;
  provider: DesktopSignInProvider;
  openExternal: (url: string) => Promise<unknown>;
};

export type StartedSignIn = {
  /** The app page to open in the browser, as a path. */
  path: string;
  result: Promise<DesktopSignInResult>;
};

const randomSecret = () => randomBytes(32).toString("base64url");

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendPage(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    connection: "close",
  });
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title} · ZeroCanvas</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${title}</h1><p>${message}</p></body></html>`,
  );
}

/** Starts listening. The caller gets the user's browser to `path`, then awaits `result`. */
export async function startSignIn(
  provider: DesktopSignInRequest["provider"],
  options: WaitOptions = {},
): Promise<StartedSignIn> {
  const verifier = randomSecret();
  const state = randomSecret();
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.timeoutMs ?? 10 * 60 * 1000),
    ...(options.signal ? [options.signal] : []),
  ]);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, DESKTOP_LOOPBACK_HOST, resolve);
  });
  const { port } = server.address() as AddressInfo;
  const result = new Promise<DesktopSignInResult>((resolve, reject) => {
    const stop = () => reject(new Error("Browser sign-in was stopped or timed out."));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", `http://${DESKTOP_LOOPBACK_HOST}`);
      if (req.method !== "GET" || url.pathname !== DESKTOP_SIGN_IN_CALLBACK_PATH) {
        sendPage(res, 404, "Page not found", "Go back to ZeroCanvas.");
        return;
      }
      const parsed = desktopSignInResultSchema.safeParse({
        code: url.searchParams.get("code"),
        verifier,
      });
      // Anything can call this port, so a wrong request is refused without ending the wait.
      if (!parsed.success || !sameText(url.searchParams.get("state") ?? "", state)) {
        sendPage(res, 400, "Sign-in didn't work", "Go back to ZeroCanvas and start again.");
        return;
      }
      sendPage(res, 200, "Go back to ZeroCanvas", "You can close this tab.");
      resolve(parsed.data);
    });
  });
  // The wait can end before anyone awaits it.
  result.catch(() => {}).finally(() => server.close());
  const query = new URLSearchParams({
    provider,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state,
    port: String(port),
  });
  return { path: `${DESKTOP_SIGN_IN_PATH}?${query}`, result };
}

export async function signInWithBrowser({
  appOrigin,
  provider,
  openExternal,
  signal,
  timeoutMs,
}: BrowserSignInOptions): Promise<DesktopSignInResult> {
  const stop = new AbortController();
  const { path, result } = await startSignIn(provider, {
    signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
    timeoutMs,
  });
  try {
    await openExternal(new URL(path, appOrigin).toString());
    return await result;
  } finally {
    stop.abort();
  }
}
