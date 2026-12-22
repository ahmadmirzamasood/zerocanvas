import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type GitHubPush, githubApp } from "./index.ts";
import { mockGitHub } from "./mock.ts";

const pem = (type: "pkcs1" | "pkcs8") =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type, format: "pem" });
const privateKey = pem("pkcs1") as string;

function setup() {
  const github = mockGitHub();
  const app = githubApp({
    clientId: "Iv1.abc",
    clientSecret: "secret",
    privateKey,
    slug: "zerocanvas",
    fetch: github.fetch,
  });
  const push = (repo: { id: number }, over: Partial<GitHubPush> = {}) =>
    app.push({
      repo: { id: repo.id, installationId: 7 },
      login: "octocat",
      branch: "main",
      message: "Publish",
      files: { "app/page.tsx": "one", "public/a.png": new Uint8Array([1, 2, 255]) },
      last: null,
      ...over,
    });
  return { github, app, push };
}
const published = async (result: Promise<unknown>) => {
  const r = (await result) as { ok: boolean; sha: string; paths: string[]; changed: boolean };
  expect(r.ok).toBe(true);
  return r;
};

describe("connecting", () => {
  it("lists only repositories the signed-in user can push to", async () => {
    const { github, app } = setup();
    github.addRepo({ full_name: "octocat/mine" });
    github.addRepo({ full_name: "org/secret", access: { octocat: "read" } });
    const input = { redirectUri: "https://app/cb", verifier: "v" };
    const connected = await app.connect({ code: "good", ...input });
    expect(connected?.login).toBe("octocat");
    expect(connected?.repos.map((r) => r.fullName)).toEqual(["octocat/mine"]);
    expect(await app.connect({ code: "forged", ...input })).toBeNull();
  });

  it("accepts both private key formats", async () => {
    for (const key of [privateKey, pem("pkcs8") as string]) {
      const github = mockGitHub();
      const repo = github.addRepo();
      const app = githubApp({
        clientId: "a",
        clientSecret: "b",
        privateKey: key,
        slug: "c",
        fetch: github.fetch,
      });
      const r = await app.push({
        repo: { id: repo.id, installationId: 7 },
        login: "octocat",
        branch: "main",
        message: "m",
        files: { a: "1" },
        last: null,
      });
      expect(r.ok).toBe(true);
    }
  });
});

describe("pushing", () => {
  it("fills an empty repository, with a token limited to it", async () => {
    const { github, push } = setup();
    github.addRepo({ full_name: "octocat/other" });
    const repo = github.addRepo();
    await published(push(repo));
    expect(github.files(repo, "main")).toMatchObject({
      "app/page.tsx": "one",
      "public/a.png": String.fromCharCode(1, 2, 255),
    });
    expect([...github.grants.values()]).toEqual([
      { repository_ids: [repo.id], permissions: { contents: "write", metadata: "read" } },
    ]);
  });

  it("adds one commit per publish, removes pages that are gone and keeps the user's files", async () => {
    const { github, push } = setup();
    const repo = github.addRepo();
    const head = github.outsideCommit(repo, "main", { LICENSE: "MIT" });
    const first = await published(push(repo, { acceptedHead: head, files: { a: "1", gone: "2" } }));
    const second = await published(push(repo, { last: first, files: { a: "3" } }));
    expect(github.files(repo, "main")).toEqual({ LICENSE: "MIT", a: "3" });
    expect(github.log(repo, "main")).toEqual(["Publish", "Publish", "outside"]);
    const same = await published(push(repo, { last: second, files: { a: "3" } }));
    expect([same.changed, same.sha]).toEqual([false, second.sha]);
  });

  it("stops when someone else has committed, until the user accepts that commit", async () => {
    const { github, push } = setup();
    const repo = github.addRepo();
    const last = await published(push(repo));
    const head = github.outsideCommit(repo, "main", { "app/page.tsx": "by hand" });
    expect(await push(repo, { last })).toEqual({ ok: false, code: "BRANCH_MOVED", head });
    expect(github.files(repo, "main")["app/page.tsx"]).toBe("by hand");
    await published(push(repo, { last, acceptedHead: head }));
    expect(github.log(repo, "main")).toContain("outside");
  });

  it("never forces: a commit that lands while we write wins", async () => {
    const { github, push } = setup();
    const repo = github.addRepo();
    const last = await published(push(repo));
    let landed = "";
    const racing = githubApp({
      clientId: "a",
      clientSecret: "b",
      privateKey,
      slug: "c",
      fetch: async (url, init) => {
        if (init?.method === "PATCH")
          landed = github.outsideCommit(repo, "main", { "app/page.tsx": "theirs" });
        return github.fetch(url, init);
      },
    });
    const r = await racing.push({
      repo: { id: repo.id, installationId: 7 },
      login: "octocat",
      branch: "main",
      message: "m",
      files: { "app/page.tsx": "ours" },
      last,
    });
    expect(r).toEqual({ ok: false, code: "BRANCH_MOVED", head: landed });
    expect(github.files(repo, "main")["app/page.tsx"]).toBe("theirs");
  });

  it("starts a new branch from the default one", async () => {
    const { github, push } = setup();
    const repo = github.addRepo();
    github.outsideCommit(repo, "main", { LICENSE: "MIT" });
    await published(push(repo, { branch: "zerocanvas", files: { a: "1" } }));
    expect(github.files(repo, "zerocanvas")).toEqual({ LICENSE: "MIT", a: "1" });
    expect(github.files(repo, "main")).toEqual({ LICENSE: "MIT" });
  });

  it("stops when the user lost access, and refuses odd branch names", async () => {
    const { github, push } = setup();
    const repo = github.addRepo({ access: { octocat: "read" } });
    expect(await push(repo)).toEqual({ ok: false, code: "NO_ACCESS" });
    expect(await push({ id: 999 })).toEqual({ ok: false, code: "NO_ACCESS" });
    for (const branch of ["../x", "a..b", "a b", "a/", "-a", "a?x=1", "a.lock", ""])
      expect(await push(repo, { branch }), branch).toEqual({ ok: false, code: "BAD_BRANCH" });
  });
});
