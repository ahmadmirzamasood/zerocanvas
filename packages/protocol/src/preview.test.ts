import { describe, expect, it } from "vitest";
import { previewFrameMessage, previewPagePath, usercontentOrigin } from "./preview.ts";

describe("usercontentOrigin", () => {
  const app = "http://localhost:3000";
  it.each([
    ["http://127.0.0.1:8791", app, "local", "http://127.0.0.1:8791"],
    [
      "https://usercontent.zerocanvas.site",
      "https://app.zerocanvas.app",
      "production",
      "https://usercontent.zerocanvas.site",
    ],
    ["http://usercontent.zerocanvas.site", "https://app.zerocanvas.app", "production", null],
    ["http://localhost:8791", app, "local", null],
    ["http://127.0.0.1:8791/", app, "local", null],
    ["http://127.0.0.1:8791/preview", app, "local", null],
    ["", app, "local", null],
    [undefined, app, "local", null],
  ] as const)("%s with app %s (%s) → %s", (value, appUrl, env, expected) => {
    expect(usercontentOrigin(value, appUrl, env)).toBe(expected);
  });
});

describe("previewFrameMessage", () => {
  it.each([
    { type: "zc-preview:ready" },
    { type: "zc-preview:escape" },
    { type: "zc-preview:navigate", path: "/about" },
    { type: "zc-preview:navigate", path: "/blog/post?x=1#top" },
    { type: "zc-preview:open", url: "https://example.com/a" },
    { type: "zc-preview:open", url: "mailto:hi@example.com" },
  ])("accepts %o", (m) => {
    expect(previewFrameMessage.safeParse(m).success).toBe(true);
  });

  it.each([
    null,
    "zc-preview:ready",
    { type: "zc-preview:ready", extra: 1 },
    { type: "zc-preview:navigate", path: "about" },
    { type: "zc-preview:navigate", path: "//evil.example" },
    { type: "zc-preview:open", url: "javascript:alert(1)" },
    { type: "zc-preview:open", url: "data:text/html,hi" },
    { type: "zc-preview:render", html: "" },
  ])("refuses %o", (m) => {
    expect(previewFrameMessage.safeParse(m).success).toBe(false);
  });
});

describe("previewPagePath", () => {
  it.each([
    ["/", "/"],
    ["/about", "/about"],
    ["/about/", "/about"],
    ["/about?ref=nav", "/about"],
    ["/about#team", "/about"],
    ["/#top", "/"],
  ])("%s → %s", (path, expected) => {
    expect(previewPagePath(path)).toBe(expected);
  });
});
