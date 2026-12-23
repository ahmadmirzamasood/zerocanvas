import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signInWithBrowser, startSignIn } from "./browser-sign-in.ts";

const CODE = "c".repeat(43);
const APP = "https://app.zerocanvas.app";

function start(options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  let open: (page: URL) => void;
  const opened = new Promise<URL>((resolve) => {
    open = resolve;
  });
  const result = signInWithBrowser({
    appOrigin: APP,
    provider: "google",
    openExternal: async (url) => open(new URL(url)),
    ...options,
  });
  return { opened, result };
}

function callback(page: URL, params: Record<string, string>): string {
  const url = new URL(`http://127.0.0.1:${page.searchParams.get("port")}/sign-in/callback`);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

describe("signInWithBrowser", () => {
  it("opens the app's page and returns the code with the matching verifier", async () => {
    const { opened, result } = start();
    const page = await opened;
    expect(page.origin + page.pathname).toBe(`${APP}/desktop-sign-in`);
    expect(page.searchParams.get("provider")).toBe("google");

    const res = await fetch(
      callback(page, { code: CODE, state: page.searchParams.get("state") ?? "" }),
    );
    expect(res.status).toBe(200);
    const { code, verifier } = await result;
    expect(code).toBe(CODE);
    expect(page.toString()).not.toContain(verifier);
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      page.searchParams.get("challenge"),
    );
    await expect(fetch(callback(page, {}))).rejects.toThrow();
  });

  it("refuses a code with the wrong state and keeps waiting for the right one", async () => {
    const { opened, result } = start();
    const page = await opened;
    const forged = await fetch(callback(page, { code: "x".repeat(43), state: "guess" }));
    expect(forged.status).toBe(400);
    await fetch(callback(page, { code: CODE, state: page.searchParams.get("state") ?? "" }));
    expect((await result).code).toBe(CODE);
  });

  it("gives an email link a page to open, and stops when the browser can't be opened", async () => {
    const { path, result } = await startSignIn("email");
    const page = new URL(path, APP);
    expect(page.searchParams.get("provider")).toBe("email");
    await fetch(callback(page, { code: CODE, state: page.searchParams.get("state") ?? "" }));
    expect((await result).code).toBe(CODE);

    let failed: URL | undefined;
    const attempt = signInWithBrowser({
      appOrigin: APP,
      provider: "github",
      openExternal: async (url) => {
        failed = new URL(url);
        throw new Error("no browser");
      },
    });
    await expect(attempt).rejects.toThrow("no browser");
    await expect(fetch(callback(failed as URL, {}))).rejects.toThrow();
  });

  it("stops waiting when cancelled or out of time", async () => {
    const abort = new AbortController();
    const cancelled = start({ signal: abort.signal });
    await cancelled.opened;
    abort.abort();
    await expect(cancelled.result).rejects.toThrow("stopped");
    await expect(start({ timeoutMs: 20 }).result).rejects.toThrow("timed out");
  });
});
