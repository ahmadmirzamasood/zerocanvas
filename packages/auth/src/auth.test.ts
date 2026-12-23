import { createHash } from "node:crypto";
import { authUsersRepo } from "@zerocanvas/db";
import { createTestDb, type TestDb } from "@zerocanvas/db/testing";
import type { EmailMessage } from "@zerocanvas/emails";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Auth, createAuth } from "./auth.ts";
import { parseAuthEnv, TURNSTILE_TEST_SECRET_KEY, TURNSTILE_TEST_SITE_KEY } from "./env.ts";
import { encodeMockCode, type MockProfile } from "./mock-oauth.ts";

const BASE = "http://localhost:3000";
let t: TestDb;
let auth: Auth;
const outbox: EmailMessage[] = [];
let ip = 0;

beforeAll(async () => {
  t = await createTestDb();
  auth = createAuth({
    db: t.db,
    env: parseAuthEnv({
      ZEROCANVAS_ENV: "local",
      BETTER_AUTH_URL: BASE,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
      ZEROCANVAS_OAUTH_MOCK: "1",
    }),
    email: { send: async (m) => void outbox.push(m) },
  });
});
afterAll(() => t.dispose());

/** A browser-ish client: cookie jar, Origin header, its own IP (rate limits are per IP). */
function client() {
  const jar = new Map<string, string>();
  const myIp = `10.0.0.${++ip}`;
  const request = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const url = path.startsWith("http") ? path : `${BASE}/api/auth${path}`;
    const headers = new Headers({ origin: BASE, "x-forwarded-for": myIp });
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.body) headers.set("content-type", "application/json");
    const res = await auth.handler(
      new Request(url, {
        method: init.method ?? (init.body ? "POST" : "GET"),
        headers,
        body: init.body ? JSON.stringify(init.body) : undefined,
        redirect: "manual",
      }),
    );
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [name, ...rest] = (pair ?? "").split("=");
      if (!name) continue;
      const value = rest.join("=");
      if (value === "" || /max-age=0/i.test(c)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  return {
    request,
    async session(): Promise<{ user: { email: string; emailVerified: boolean } } | null> {
      const res = await request("/get-session");
      return (await res.json()) as { user: { email: string; emailVerified: boolean } } | null;
    },
    async oauth(provider: "google" | "github", profile: MockProfile) {
      const start = await request("/sign-in/social", {
        body: { provider, callbackURL: "/dashboard" },
      });
      const { url } = (await start.json()) as { url: string };
      const state = new URL(url).searchParams.get("state") ?? "";
      const cb = new URL(`${BASE}/api/auth/callback/${provider}`);
      cb.searchParams.set("code", encodeMockCode(provider, profile));
      cb.searchParams.set("state", state);
      return request(cb.toString());
    },
  };
}

const lastLink = (to: string) => {
  const m = [...outbox].reverse().find((x) => x.to === to);
  return m?.text.match(/https?:\/\/\S+/)?.[0] ?? "";
};

describe("desktop app sign-in", () => {
  const VERIFIER = "v".repeat(43);
  const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
  const profile = { sub: "desk", email: "desk@example.com", name: "Desk", emailVerified: true };

  async function browserCode() {
    const browser = client();
    await browser.oauth("google", profile);
    const res = await browser.request("/desktop/authorize", { body: { challenge } });
    expect(res.status).toBe(200);
    return { browser, code: ((await res.json()) as { code: string }).code };
  }

  it("gives the app its own session, once per code", async () => {
    const { browser, code } = await browserCode();
    const app = client();
    const ok = await app.request("/desktop/exchange", { body: { code, verifier: VERIFIER } });
    expect(ok.status).toBe(200);
    expect((await app.session())?.user.email).toBe(profile.email);

    const again = client();
    const reused = await again.request("/desktop/exchange", { body: { code, verifier: VERIFIER } });
    expect(reused.status).toBe(400);
    expect(await again.session()).toBeNull();

    await browser.request("/sign-out", { body: {} });
    expect(await browser.session()).toBeNull();
    expect((await app.session())?.user.email).toBe(profile.email);
  });

  it("refuses a code without the app's verifier, and uses the code up", async () => {
    const { code } = await browserCode();
    const thief = client();
    const body = { code, verifier: "w".repeat(43) };
    expect((await thief.request("/desktop/exchange", { body })).status).toBe(400);
    expect(await thief.session()).toBeNull();
    const late = await client().request("/desktop/exchange", {
      body: { code, verifier: VERIFIER },
    });
    expect(late.status).toBe(400);
  });

  it("gives codes only to signed-in browsers", async () => {
    const res = await client().request("/desktop/authorize", { body: { challenge } });
    expect(res.status).toBe(401);
  });
});

describe("email and password", () => {
  it("requires verification before sign-in, then verifies through the emailed link", async () => {
    const c = client();
    const email = "pw@example.com";
    const signUp = await c.request("/sign-up/email", {
      body: { email, password: "correct horse battery", name: "Pat" },
    });
    expect(signUp.status).toBe(200);
    expect(await c.session()).toBeNull();
    const early = await c.request("/sign-in/email", {
      body: { email, password: "correct horse battery" },
    });
    expect(early.status).toBe(403);

    const link = lastLink(email);
    expect(link).toContain("/api/auth/verify-email?token=");
    const verify = await c.request(link);
    expect([200, 302]).toContain(verify.status);
    expect((await c.session())?.user.emailVerified).toBe(true);

    const other = client();
    const ok = await other.request("/sign-in/email", {
      body: { email, password: "correct horse battery" },
    });
    expect(ok.status).toBe(200);
    const bad = await client().request("/sign-in/email", {
      body: { email, password: "wrong pw!!" },
    });
    expect(bad.status).toBe(401);
  });

  it("answers a sign-up for a taken address like any other, and tells the owner by email", async () => {
    const email = "taken@example.com";
    await client().oauth("google", { sub: "5", email, name: "T", emailVerified: true });
    const before = outbox.length;

    const fresh = await client().request("/sign-up/email", {
      body: { email: "fresh@example.com", password: "correct horse battery", name: "F" },
    });
    const taken = await client().request("/sign-up/email", {
      body: { email, password: "another long password", name: "X" },
    });
    expect(taken.status).toBe(fresh.status);
    expect(Object.keys(await taken.json()).sort()).toEqual(Object.keys(await fresh.json()).sort());

    const sent = outbox.slice(before).filter((m) => m.to === email);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("You already have a ZeroCanvas account");
    expect(lastLink(email)).toBe(`${BASE}/sign-in`);
    // No verification link: that could verify a password someone else chose.
    expect(sent[0]?.text).not.toContain("/api/auth/verify-email");
    const user = await authUsersRepo(t.db).findByEmail(email);
    expect(await authUsersRepo(t.db).providers(user?.id ?? "")).toEqual(["google"]);
  });

  it("rejects short passwords", async () => {
    const res = await client().request("/sign-up/email", {
      body: { email: "short@example.com", password: "short", name: "S" },
    });
    expect(res.status).toBe(400);
  });
});

describe("magic link", () => {
  it("signs up and signs in from the emailed link", async () => {
    const c = client();
    const email = "magic@example.com";
    const res = await c.request("/sign-in/magic-link", {
      body: { email, callbackURL: "/dashboard" },
    });
    expect(res.status).toBe(200);
    const link = lastLink(email);
    expect(link).toContain("/api/auth/magic-link/verify?token=");
    const verify = await c.request(link);
    expect(verify.status).toBe(302);
    expect((await c.session())?.user.email).toBe(email);
  });
});

describe("OAuth (mock provider) and account linking", () => {
  it("signs in with Google and GitHub, linking by verified email", async () => {
    const email = "oauth@example.com";
    const g = client();
    const res = await g.oauth("google", { sub: "1", email, name: "O", emailVerified: true });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard");
    expect((await g.session())?.user.email).toBe(email);

    const gh = client();
    await gh.oauth("github", { sub: "9", email, name: "O", emailVerified: true });
    expect((await gh.session())?.user.email).toBe(email);
    const user = await authUsersRepo(t.db).findByEmail(email);
    expect(await authUsersRepo(t.db).providers(user?.id ?? "")).toEqual(["github", "google"]);
  });

  it("does not link an unverified provider email to an existing account", async () => {
    const email = "nolink@example.com";
    await client().oauth("google", { sub: "2", email, name: "N", emailVerified: true });
    const attacker = client();
    const res = await attacker.oauth("github", {
      sub: "3",
      email,
      name: "X",
      emailVerified: false,
    });
    expect(res.headers.get("location")).toMatch(/error=/);
    expect(await attacker.session()).toBeNull();
    const user = await authUsersRepo(t.db).findByEmail(email);
    expect(await authUsersRepo(t.db).providers(user?.id ?? "")).toEqual(["google"]);
  });

  it("drops an unverified password when the real owner signs in with Google", async () => {
    const email = "prehijack@example.com";
    await client().request("/sign-up/email", {
      body: { email, password: "attacker password", name: "Attacker" },
    });
    const owner = client();
    await owner.oauth("google", { sub: "4", email, name: "Owner", emailVerified: true });
    expect((await owner.session())?.user.email).toBe(email);
    const user = await authUsersRepo(t.db).findByEmail(email);
    expect(await authUsersRepo(t.db).providers(user?.id ?? "")).toEqual(["google"]);
    const attacker = await client().request("/sign-in/email", {
      body: { email, password: "attacker password" },
    });
    expect(attacker.status).not.toBe(200);
  });
});

describe("OAuth (real providers)", () => {
  // Signing out of ZeroCanvas doesn't sign anyone out of Google or GitHub, and GitHub skips its
  // own screen for an app the user already approved. Ask both for the account picker, so the next
  // person at a shared computer isn't signed straight into the last person's account.
  it("asks Google and GitHub to show the account picker every time", async () => {
    const real = createAuth({
      db: t.db,
      env: parseAuthEnv({
        ZEROCANVAS_ENV: "local",
        BETTER_AUTH_URL: BASE,
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
        GOOGLE_CLIENT_ID: "google-client",
        GOOGLE_CLIENT_SECRET: "google-secret",
        GITHUB_CLIENT_ID: "github-client",
        GITHUB_CLIENT_SECRET: "github-secret",
      }),
      email: { send: async () => {} },
    });
    for (const provider of ["google", "github"] as const) {
      const res = await real.handler(
        new Request(`${BASE}/api/auth/sign-in/social`, {
          method: "POST",
          headers: {
            origin: BASE,
            "content-type": "application/json",
            "x-forwarded-for": "10.9.9.9",
          },
          body: JSON.stringify({ provider, callbackURL: "/dashboard" }),
        }),
      );
      const { url } = (await res.json()) as { url: string };
      expect(new URL(url).searchParams.get("prompt"), provider).toBe("select_account");
    }
  });
});

describe("Turnstile", () => {
  // Per-IP limits don't stop someone who changes IP, so guessing and mail-sending need a check.
  it("is asked for wherever a password is tried or an email is sent", async () => {
    const guarded = createAuth({
      db: t.db,
      env: parseAuthEnv({
        ZEROCANVAS_ENV: "local",
        BETTER_AUTH_URL: BASE,
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
        TURNSTILE_SITE_KEY: TURNSTILE_TEST_SITE_KEY,
        TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET_KEY,
      }),
      email: { send: async () => {} },
    });
    const paths = [
      "/sign-up/email",
      "/sign-in/email",
      "/sign-in/magic-link",
      "/request-password-reset",
      "/send-verification-email",
    ];
    for (const path of paths) {
      const res = await guarded.handler(
        new Request(`${BASE}/api/auth${path}`, {
          method: "POST",
          headers: {
            origin: BASE,
            "content-type": "application/json",
            "x-forwarded-for": "10.8.8.8",
          },
          body: JSON.stringify({ email: "x@example.com", password: "correct horse battery" }),
        }),
      );
      // No token in the request: refused before Cloudflare or the handler is called.
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { message: string }).message, path).toMatch(/captcha/i);
    }
  });
});

describe("rate limits", () => {
  it("limits sign-up attempts per IP", async () => {
    const c = client();
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await c.request("/sign-up/email", {
        body: { email: `rl${i}@example.com`, password: "correct horse battery", name: "R" },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("Turnstile", () => {
  it("rejects sign-up without a captcha token when Turnstile is on", async () => {
    const guarded = createAuth({
      db: t.db,
      env: parseAuthEnv({
        ZEROCANVAS_ENV: "local",
        BETTER_AUTH_URL: BASE,
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
      }),
      email: { send: async () => {} },
    });
    const res = await guarded.handler(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          origin: BASE,
          "content-type": "application/json",
          "x-forwarded-for": "10.9.9.9",
        },
        body: JSON.stringify({
          email: "cap@example.com",
          password: "correct horse battery",
          name: "C",
        }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await authUsersRepo(t.db).findByEmail("cap@example.com")).toBeNull();
  });
});
