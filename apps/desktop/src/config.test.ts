import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allowRuntimeInCsp,
  DEFAULT_DESKTOP_APP_URL,
  isSafeExternalUrl,
  isTrustedSenderOrigin,
  parseDesktopAppConfig,
} from "./config.ts";

describe("apps/desktop config and origin trust helpers", () => {
  it("parses default and overridden app URLs and smoke-check flags", () => {
    const def = parseDesktopAppConfig({}, [], "/repo/apps/desktop/dist");
    expect(def.appUrl).toBe(`${DEFAULT_DESKTOP_APP_URL}/`);
    expect(def.appOrigin).toBe("http://localhost:3000");
    expect(def.smokeCheck).toBe(false);

    const custom = parseDesktopAppConfig(
      {
        ZEROCANVAS_DESKTOP_APP_URL: "https://app.zerocanvas.app/p/123",
        ZEROCANVAS_DESKTOP_SERVER_ENTRY: "/custom/server.mjs",
      },
      ["--smoke-check"],
      "/repo/apps/desktop/dist",
    );
    expect(custom.appOrigin).toBe("https://app.zerocanvas.app");
    expect(custom.serverEntryPath).toBe("/custom/server.mjs");
    expect(custom.smokeCheck).toBe(true);

    expect(() =>
      parseDesktopAppConfig({ ZEROCANVAS_DESKTOP_APP_URL: "file:///etc/passwd" }),
    ).toThrow();
  });

  it("opens the hosted app and the bundled server once installed", () => {
    const installed = parseDesktopAppConfig(
      {},
      [],
      "/app/resources/app.asar/dist",
      "/app/resources",
    );
    // The home page has no sign-in link; the dashboard sends signed-out users to sign in.
    expect(new URL(installed.appUrl).pathname).toBe("/dashboard");
    expect(installed.appOrigin).toMatch(/^https:/);
    expect(installed.serverEntryPath).toBe(join("/app/resources", "desktop-server", "index.mjs"));
  });

  it("trusts only the exact configured app origin for IPC credential requests", () => {
    expect(
      isTrustedSenderOrigin("https://app.zerocanvas.app/p/proj-1", "https://app.zerocanvas.app"),
    ).toBe(true);
    expect(
      isTrustedSenderOrigin("https://app.zerocanvas.app.evil.test/", "https://app.zerocanvas.app"),
    ).toBe(false);
    expect(isTrustedSenderOrigin("http://app.zerocanvas.app/", "https://app.zerocanvas.app")).toBe(
      false,
    );
    expect(isTrustedSenderOrigin("file:///index.html", "https://app.zerocanvas.app")).toBe(false);
    expect(isTrustedSenderOrigin(undefined, "https://app.zerocanvas.app")).toBe(false);
  });

  it("allows only http(s) URLs for shell.openExternal", () => {
    expect(isSafeExternalUrl("https://zerocanvas.app/docs")).toBe(true);
    expect(isSafeExternalUrl("http://localhost:3000")).toBe(true);
    expect(isSafeExternalUrl("file:///C:/Windows/System32/calc.exe")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("not-a-url")).toBe(false);
  });

  it("adds the runtime to connect-src and leaves the rest of the policy alone", () => {
    const runtime = ["http://127.0.0.1:5000", "ws://127.0.0.1:5000"];
    expect(allowRuntimeInCsp("default-src 'self'; connect-src 'self' wss://rt.app", runtime)).toBe(
      "default-src 'self'; connect-src 'self' wss://rt.app http://127.0.0.1:5000 ws://127.0.0.1:5000",
    );
    expect(allowRuntimeInCsp("default-src 'none'; img-src *", runtime)).toBe(
      "default-src 'none'; img-src *; connect-src http://127.0.0.1:5000 ws://127.0.0.1:5000",
    );
    expect(allowRuntimeInCsp("frame-ancestors 'none'", runtime)).toBe("frame-ancestors 'none'");
  });
});
