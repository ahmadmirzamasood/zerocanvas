import { describe, expect, it, vi } from "vitest";
import {
  createEmailSender,
  EmailConfigError,
  renderAuthEmail,
  renderCommentEmail,
} from "./index.ts";

const url = "http://localhost:3000/api/auth/verify-email?token=abc&callbackURL=%2Fdashboard";

describe("renderAuthEmail", () => {
  it("renders html and text with the action link for each kind", async () => {
    for (const kind of ["verify-email", "magic-link", "reset-password"] as const) {
      const msg = await renderAuthEmail({ kind, to: "a@example.com", url });
      expect(msg.subject).toMatch(/ZeroCanvas/);
      expect(msg.html).toContain('href="http://localhost:3000/api/auth/verify-email?token=abc');
      expect(msg.text).toContain("http://localhost:3000/api/auth/verify-email?token=abc");
    }
  });

  it("points an existing owner to sign-in, with no expiry and its own footer", async () => {
    const msg = await renderAuthEmail({
      kind: "account-exists",
      to: "a@example.com",
      url: "http://localhost:3000/sign-in",
    });
    expect(msg.subject).toBe("You already have a ZeroCanvas account");
    expect(msg.html).toContain('href="http://localhost:3000/sign-in"');
    expect(msg.text).not.toContain("expires");
    expect(msg.text).toContain("Nothing about your account has changed.");
    expect(msg.text).not.toContain("Nobody can use the link");
  });

  it("escapes the URL in html", async () => {
    const msg = await renderAuthEmail({
      kind: "magic-link",
      to: "a@example.com",
      url: 'http://x/"><script>alert(1)</script>',
    });
    expect(msg.html).not.toContain("<script>alert(1)</script>");
  });
});

describe("createEmailSender", () => {
  const message = { to: "a@example.com", subject: "s", html: "<p>h</p>", text: "go http://x/y" };

  it("uses Resend when a key is set", async () => {
    const fetchMock = vi.fn(async () => new Response('{"id":"1"}', { status: 200 }));
    const sender = createEmailSender({
      env: "staging",
      resendApiKey: "re_test",
      from: "ZeroCanvas <hi@example.com>",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await sender.send(message);
    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer re_test");
    expect(JSON.parse(String(init.body))).toMatchObject({ to: "a@example.com", subject: "s" });
  });

  it("fails loudly when Resend rejects", async () => {
    const sender = createEmailSender({
      env: "production",
      resendApiKey: "re_test",
      from: "x@example.com",
      fetch: (async () => new Response("bad", { status: 422 })) as unknown as typeof fetch,
    });
    await expect(sender.send(message)).rejects.toThrow(/HTTP 422/);
  });

  it("uses the dev outbox only for local", async () => {
    const outbox = vi.fn(async () => {});
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    await createEmailSender({ env: "local", devOutbox: outbox }).send(message);
    expect(outbox).toHaveBeenCalledWith(message);
    log.mockRestore();
    expect(() => createEmailSender({ env: "staging" })).toThrow(EmailConfigError);
  });
});

describe("renderCommentEmail", () => {
  it("says who and why, quotes the comment as text and links the thread", async () => {
    const msg = await renderCommentEmail({
      to: "b@example.com",
      reason: "mention",
      authorName: "Ann",
      projectName: "Bakery site",
      body: "Can you <b>check</b> the hero? <script>alert(1)</script>",
      url: "http://localhost:3000/projects/p1?comment=t1",
    });
    expect(msg.subject).toBe("Ann mentioned you on Bakery site");
    expect(msg.html).not.toContain("<script>alert(1)</script>");
    expect(msg.html).not.toContain("<b>check</b>");
    expect(msg.text).toContain("Can you <b>check</b> the hero?");
    expect(msg.text).toContain("http://localhost:3000/projects/p1?comment=t1");
  });

  it("clips long comments", async () => {
    const msg = await renderCommentEmail({
      to: "b@example.com",
      reason: "reply",
      authorName: "Ann",
      projectName: "P",
      body: "x".repeat(2000),
      url: "http://x/",
    });
    expect(msg.subject).toBe("Ann replied in a thread on P");
    expect(msg.text).not.toContain("x".repeat(600));
  });
});
