import { describe, expect, it } from "vitest";
import { needsReseal, openSecret, sealSecret } from "./index.ts";

const KEY = "test-integrations-key-0123456789abcdef";
const NEXT = "another-integrations-key-0123456789abc";
const bind = { workspaceId: "ws1", provider: "github" };

describe("integration secrets", () => {
  it("round-trips and never stores plaintext", async () => {
    const sealed = await sealSecret("sk-ant-secret-value", KEY, bind);
    expect(sealed).not.toContain("secret-value");
    expect(await openSecret(sealed, KEY, bind)).toBe("sk-ant-secret-value");
    expect(await sealSecret("x", KEY, bind)).not.toBe(await sealSecret("x", KEY, bind));
  });

  it("refuses another workspace, another key or a tampered value", async () => {
    const sealed = await sealSecret("sk-ant-secret-value", KEY, bind);
    expect(await openSecret(sealed, KEY, { ...bind, workspaceId: "ws2" })).toBeNull();
    expect(await openSecret(sealed, `${KEY}x`, bind)).toBeNull();
    const parts = sealed.split(".");
    for (const i of [2, 3, 4, 5]) {
      const bad = parts.map((p, at) => (at === i ? `${p[0] === "A" ? "B" : "A"}${p.slice(1)}` : p));
      expect(await openSecret(bad.join("."), KEY, bind)).toBeNull();
    }
    expect(await openSecret("garbage", KEY, bind)).toBeNull();
    await expect(sealSecret("x", "short", bind)).rejects.toThrow("32");
    await expect(sealSecret("x", `1:${KEY} 1:${NEXT}`, bind)).rejects.toThrow("twice");
  });

  it("opens values sealed before envelope encryption", async () => {
    // This fixture was sealed for the provider it was written for; the binding is part of the AAD.
    const legacy = { workspaceId: "ws1", provider: "anthropic" };
    const old = "v1.DRdt-X888VGJZJCb.X-5B0DZkuO8dR0LRkDV9XhoLHVeCMFcYRblI_XaHwRIrNmg";
    expect(await openSecret(old, KEY, legacy)).toBe("sk-ant-secret-value");
    expect(await openSecret(old, `2:${NEXT} 1:${KEY}`, legacy)).toBe("sk-ant-secret-value");
    expect(needsReseal(old, KEY)).toBe(true);
  });

  it("rotates: the new key seals, the old one still opens", async () => {
    const before = await sealSecret("token", KEY, bind);
    expect(needsReseal(before, KEY)).toBe(false);
    const both = `2:${NEXT} 1:${KEY}`;
    expect(await openSecret(before, both, bind)).toBe("token");
    expect(needsReseal(before, both)).toBe(true);
    const after = await sealSecret("token", both, bind);
    expect(needsReseal(after, both)).toBe(false);
    expect(await openSecret(after, `2:${NEXT}`, bind)).toBe("token");
    expect(await openSecret(before, `2:${NEXT}`, bind)).toBeNull();
  });
});
