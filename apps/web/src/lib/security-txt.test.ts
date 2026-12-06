import { describe, expect, it } from "vitest";
import { securityContact, securityTxt } from "./security-txt";

describe("security.txt (RFC 9116)", () => {
  it("has a contact, a future expiry, a canonical URL and the policy", () => {
    const now = new Date("2026-12-05T10:00:00Z");
    const txt = securityTxt({
      appUrl: "https://app.zerocanvas.app/x",
      contact: "mailto:security@zerocanvas.app",
      now,
    });
    expect(txt).toBe(
      [
        "Contact: mailto:security@zerocanvas.app",
        "Expires: 2027-06-01T00:00:00.000Z",
        "Preferred-Languages: en",
        "Canonical: https://app.zerocanvas.app/.well-known/security.txt",
        "Policy: https://app.zerocanvas.app/security",
        "",
      ].join("\n"),
    );
    const expires = new Date(/Expires: (.+)/.exec(txt)?.[1] ?? "");
    expect(expires.getTime() - now.getTime()).toBeLessThan(366 * 86_400_000);
  });

  it("falls back to the policy page, and accepts only mailto: or https: contacts", () => {
    const txt = securityTxt({ appUrl: "http://localhost:3000", contact: null, now: new Date() });
    expect(txt).toContain("Contact: http://localhost:3000/security\n");
    expect(securityContact("mailto:a@b.co")).toBe("mailto:a@b.co");
    expect(securityContact("https://x.test/report")).toBe("https://x.test/report");
    expect(securityContact("javascript:alert(1)")).toBeNull();
    expect(securityContact("http://x.test")).toBeNull();
    expect(securityContact(undefined)).toBeNull();
  });
});
