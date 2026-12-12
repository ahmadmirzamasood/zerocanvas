import type { IncomingMessage } from "node:http";
import { DESKTOP_WS_PROTOCOL } from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import {
  constantTimeEqual,
  extractBearerToken,
  generateLaunchToken,
  normalizeOrigin,
  parseAllowedOrigins,
  verifyCorsPreflight,
  verifyHttpRequest,
  verifyWsUpgrade,
} from "./auth.ts";

function fakeReq(headers: Record<string, string | undefined>, url = "/health"): IncomingMessage {
  return { headers, url } as unknown as IncomingMessage;
}

describe("desktop-server auth helpers", () => {
  const token = generateLaunchToken();
  const allowedOrigins = parseAllowedOrigins("http://localhost:3000, https://app.zerocanvas.app");

  it("generates distinct 256-bit launch tokens and compares them in constant time", () => {
    const other = generateLaunchToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(token).not.toBe(other);
    expect(constantTimeEqual(token, token)).toBe(true);
    expect(constantTimeEqual(token, other)).toBe(false);
    expect(constantTimeEqual(token, `${token}x`)).toBe(false);
  });

  it("normalizes origins and rejects non-http(s) schemes", () => {
    expect(normalizeOrigin("https://app.zerocanvas.app/p/123")).toBe("https://app.zerocanvas.app");
    expect(normalizeOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeOrigin("file:///etc/passwd")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("not-a-url")).toBeNull();
    expect(() => parseAllowedOrigins("file:///tmp")).toThrow();
  });

  it("extracts bearer tokens strictly", () => {
    expect(extractBearerToken(`Bearer ${token}`)).toBe(token);
    expect(extractBearerToken(`bearer ${token}`)).toBe(token);
    expect(extractBearerToken("Bearer short")).toBeNull();
    expect(extractBearerToken(`Basic ${token}`)).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });

  it("verifies HTTP requests for valid token + origin and rejects invalid/foreign ones", () => {
    const config = { token, allowedOrigins };
    expect(
      verifyHttpRequest(
        fakeReq({ authorization: `Bearer ${token}`, origin: "http://localhost:3000" }),
        config,
      ),
    ).toEqual({ ok: true, origin: "http://localhost:3000" });

    // Non-browser loopback calls without Origin are allowed when requireOrigin is false.
    expect(verifyHttpRequest(fakeReq({ authorization: `Bearer ${token}` }), config)).toEqual({
      ok: true,
      origin: null,
    });

    // Missing Origin rejected when requireOrigin is true.
    expect(
      verifyHttpRequest(fakeReq({ authorization: `Bearer ${token}` }), {
        ...config,
        requireOrigin: true,
      }),
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN_ORIGIN" });

    // Foreign Origin rejected even with valid token.
    expect(
      verifyHttpRequest(
        fakeReq({ authorization: `Bearer ${token}`, origin: "https://evil.example" }),
        config,
      ),
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN_ORIGIN" });

    // Missing or wrong token rejected with 401.
    expect(verifyHttpRequest(fakeReq({ origin: "http://localhost:3000" }), config)).toMatchObject({
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
    });

    // Query-string tokens are never accepted.
    expect(
      verifyHttpRequest(
        fakeReq({ origin: "http://localhost:3000" }, `/health?token=${token}`),
        config,
      ),
    ).toMatchObject({ ok: false, status: 401, code: "UNAUTHORIZED" });
  });

  it("validates CORS preflight origins", () => {
    expect(
      verifyCorsPreflight(fakeReq({ origin: "https://app.zerocanvas.app" }), allowedOrigins),
    ).toEqual({ ok: true, origin: "https://app.zerocanvas.app" });
    expect(
      verifyCorsPreflight(fakeReq({ origin: "https://evil.example" }), allowedOrigins),
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN_ORIGIN" });
    expect(verifyCorsPreflight(fakeReq({}), allowedOrigins)).toMatchObject({
      ok: false,
      status: 403,
      code: "FORBIDDEN_ORIGIN",
    });
  });

  it("verifies WebSocket upgrades via Bearer header or subprotocol", () => {
    const config = { token, allowedOrigins };
    expect(
      verifyWsUpgrade(
        fakeReq({
          origin: "http://localhost:3000",
          "sec-websocket-protocol": `${DESKTOP_WS_PROTOCOL}, ${token}`,
        }),
        config,
        DESKTOP_WS_PROTOCOL,
      ),
    ).toEqual({
      ok: true,
      origin: "http://localhost:3000",
      selectedSubprotocol: DESKTOP_WS_PROTOCOL,
    });

    expect(
      verifyWsUpgrade(
        fakeReq({
          origin: "http://localhost:3000",
          authorization: `Bearer ${token}`,
        }),
        config,
        DESKTOP_WS_PROTOCOL,
      ),
    ).toEqual({ ok: true, origin: "http://localhost:3000" });

    expect(
      verifyWsUpgrade(
        fakeReq({
          origin: "https://evil.example",
          "sec-websocket-protocol": `${DESKTOP_WS_PROTOCOL}, ${token}`,
        }),
        config,
        DESKTOP_WS_PROTOCOL,
      ),
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN_ORIGIN" });

    expect(
      verifyWsUpgrade(
        fakeReq({
          origin: "http://localhost:3000",
          "sec-websocket-protocol": `${DESKTOP_WS_PROTOCOL}, ${"z".repeat(43)}`,
        }),
        config,
        DESKTOP_WS_PROTOCOL,
      ),
    ).toMatchObject({ ok: false, status: 401, code: "UNAUTHORIZED" });
  });
});
