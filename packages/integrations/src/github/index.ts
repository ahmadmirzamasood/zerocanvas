/**
 * GitHub App (PRD F21, P9-4). Two credentials, both short-lived and never stored: the user's
 * token, used once while connecting to see which repositories they can push to, and installation
 * tokens, made for one push and one repository. `installation_id` in a URL can be forged, so it
 * is never read; installations come from the signed-in user's own list.
 */

export type GitHubConfig = {
  clientId: string;
  clientSecret: string;
  /** The PEM file GitHub gives when you create a private key. */
  privateKey: string;
  /** The app's name in github.com/apps/<slug>. */
  slug: string;
  fetch?: typeof fetch;
};

/** From the secrets in docs/runbooks/github-app-setup.md; null until all of them are set. */
export function githubConfig(env: Record<string, unknown>): GitHubConfig | null {
  const value = (name: string) => {
    const v = env[`GITHUB_APP_${name}`];
    return typeof v === "string" ? v : "";
  };
  const config = {
    clientId: value("CLIENT_ID"),
    clientSecret: value("CLIENT_SECRET"),
    privateKey: value("PRIVATE_KEY"),
    slug: value("SLUG"),
  };
  return Object.values(config).every(Boolean) ? config : null;
}

export type GitHubRepo = {
  id: number;
  installationId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
};

export type GitHubPush = {
  repo: Pick<GitHubRepo, "id" | "installationId">;
  /** Who connected GitHub; the push stops if they can no longer write to the repository. */
  login: string;
  branch: string;
  message: string;
  files: Record<string, string | Uint8Array>;
  /** Our last commit on the branch and the files it generated; null before the first push. */
  last: { sha: string; paths: string[] } | null;
  /** A branch head made by someone else that the user agreed to build on. */
  acceptedHead?: string;
};

export type GitHubPushResult =
  | { ok: true; sha: string; url: string; changed: boolean; paths: string[] }
  /** The branch has commits ZeroCanvas didn't make: ask, then push with `acceptedHead`. */
  | { ok: false; code: "BRANCH_MOVED"; head: string }
  | { ok: false; code: "NO_ACCESS" | "BAD_BRANCH" };

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    // Never the response body: it can quote the request.
    super(`GitHub answered ${status} for ${path}`);
  }
}

const API = "https://api.github.com";
const b64url = (bytes: Uint8Array | string) =>
  base64(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** GitHub's keys are PKCS#1; Web Crypto only reads PKCS#8, which is the same key in a wrapper. */
function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\\n|\s/g, "")), (c) =>
    c.charCodeAt(0),
  );
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return der;
  const head = (tag: number, length: number) => [tag, 0x82, length >> 8, length & 0xff];
  // version 0, then the rsaEncryption algorithm id.
  const id = [2, 1, 0, 48, 13, 6, 9, 42, 134, 72, 134, 247, 13, 1, 1, 1, 5, 0];
  return new Uint8Array([
    ...head(0x30, id.length + 4 + der.length),
    ...id,
    ...head(0x04, der.length),
    ...der,
  ]);
}

async function appJwt(config: GitHubConfig, now = Date.now()): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8(config.privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const iat = Math.floor(now / 1000) - 60;
  const body = `${b64url('{"alg":"RS256","typ":"JWT"}')}.${b64url(
    JSON.stringify({ iat, exp: iat + 600, iss: config.clientId }),
  )}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(body),
  );
  return `${body}.${b64url(new Uint8Array(signature))}`;
}

type ApiRepo = {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  permissions?: { push?: boolean };
};
type Entry = { path: string; type: string; sha: string };

const BRANCH = /^(?!.*(?:\.\.|\/\/|\.lock(?:\/|$)|\/\.))[A-Za-z0-9_][\w./-]{0,199}(?<![./])$/;

export function githubApp(config: GitHubConfig) {
  const send = config.fetch ?? fetch;

  /** Null for the statuses in `missing`. */
  async function api<T>(
    token: string,
    path: string,
    init: { method?: string; body?: unknown; missing?: number[] } = {},
  ): Promise<T | null> {
    const res = await send(`${API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "ZeroCanvas",
        "x-github-api-version": "2022-11-28",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (init.missing?.includes(res.status)) return null;
    if (!res.ok) throw new GitHubError(res.status, path);
    return (await res.json()) as T;
  }
  async function must<T>(token: string, path: string, method = "GET", body?: unknown): Promise<T> {
    return (await api<T>(token, path, { method, body })) as T;
  }

  return {
    /** Where users choose which repositories ZeroCanvas may write to. */
    installUrl: `https://github.com/apps/${config.slug}/installations/new`,

    authorizeUrl(input: { state: string; redirectUri: string; challenge: string }): string {
      const url = new URL("https://github.com/login/oauth/authorize");
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: input.redirectUri,
        state: input.state,
        code_challenge: input.challenge,
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    },

    /** Who signed in and the repositories they can push to; null when the code isn't valid. */
    async connect(input: {
      code: string;
      redirectUri: string;
      verifier: string;
    }): Promise<{ login: string; repos: GitHubRepo[] } | null> {
      const res = await send("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.verifier,
        }),
      });
      if (!res.ok) throw new GitHubError(res.status, "/login/oauth/access_token");
      const { access_token: token } = (await res.json()) as { access_token?: string };
      if (!token) return null;
      const { login } = await must<{ login: string }>(token, "/user");
      const { installations } = await must<{ installations: { id: number }[] }>(
        token,
        "/user/installations?per_page=100",
      );
      const repos: GitHubRepo[] = [];
      for (const { id } of installations) {
        // 300 repositories per account is plenty for a picker.
        for (let page = 1; page <= 3; page++) {
          const { repositories } = await must<{ repositories: ApiRepo[] }>(
            token,
            `/user/installations/${id}/repositories?per_page=100&page=${page}`,
          );
          for (const r of repositories)
            if (r.permissions?.push)
              repos.push({
                id: r.id,
                installationId: id,
                fullName: r.full_name,
                private: r.private,
                defaultBranch: r.default_branch,
              });
          if (repositories.length < 100) break;
        }
      }
      return { login, repos };
    },

    /** One commit on the branch. Never forces, and keeps files ZeroCanvas didn't generate. */
    async push(input: GitHubPush): Promise<GitHubPushResult> {
      if (!BRANCH.test(input.branch)) return { ok: false, code: "BAD_BRANCH" };
      const made = await api<{ token: string }>(
        await appJwt(config),
        `/app/installations/${input.repo.installationId}/access_tokens`,
        {
          method: "POST",
          body: {
            repository_ids: [input.repo.id],
            permissions: { contents: "write", metadata: "read" },
          },
          missing: [403, 404, 422],
        },
      );
      if (!made) return { ok: false, code: "NO_ACCESS" };
      const { token } = made;
      const repo = await api<ApiRepo>(token, `/repositories/${input.repo.id}`, {
        missing: [403, 404],
      });
      if (!repo) return { ok: false, code: "NO_ACCESS" };
      const base = `/repos/${repo.full_name}`;
      const access = await api<{ permission: string }>(
        token,
        `${base}/collaborators/${encodeURIComponent(input.login)}/permission`,
        { missing: [403, 404] },
      );
      if (access?.permission !== "admin" && access?.permission !== "write")
        return { ok: false, code: "NO_ACCESS" };

      // 409 is how GitHub answers for a repository without commits.
      const headOf = async (branch: string) =>
        (
          await api<{ object: { sha: string } }>(token, `${base}/git/ref/heads/${branch}`, {
            missing: [404, 409],
          })
        )?.object.sha ?? null;
      const head = await headOf(input.branch);
      if (head && head !== input.last?.sha && head !== input.acceptedHead)
        return { ok: false, code: "BRANCH_MOVED", head };

      let parent = head ?? (await headOf(repo.default_branch));
      // The Git Data API can't write to an empty repository; the Contents API makes its first commit.
      let seeded = false;
      if (!parent) {
        const first = await must<{ commit: { sha: string } }>(
          token,
          `${base}/contents/README.md`,
          "PUT",
          {
            message: "Create repository",
            content: base64(new TextEncoder().encode(`# ${repo.full_name.split("/")[1]}\n`)),
            branch: input.branch,
          },
        );
        parent = first.commit.sha;
        seeded = true;
      }

      const { tree: old } = await must<{ tree: { sha: string } }>(
        token,
        `${base}/git/commits/${parent}`,
      );
      const current = await must<{ tree: Entry[] }>(
        token,
        `${base}/git/trees/${old.sha}?recursive=1`,
      );
      const there = new Set(current.tree.filter((e) => e.type === "blob").map((e) => e.path));
      const tree: object[] = [];
      for (const [path, content] of Object.entries(input.files)) {
        const file = { path, mode: "100644", type: "blob" };
        if (typeof content === "string") tree.push({ ...file, content });
        else {
          const blob = await must<{ sha: string }>(token, `${base}/git/blobs`, "POST", {
            content: base64(content),
            encoding: "base64",
          });
          tree.push({ ...file, sha: blob.sha });
        }
      }
      // Files an earlier publish generated and this one doesn't, such as a deleted page.
      for (const path of input.last?.paths ?? [])
        if (!(path in input.files) && there.has(path))
          tree.push({ path, mode: "100644", type: "blob", sha: null });

      const paths = Object.keys(input.files);
      const url = (sha: string) => `https://github.com/${repo.full_name}/commit/${sha}`;
      const next = await must<{ sha: string }>(token, `${base}/git/trees`, "POST", {
        base_tree: old.sha,
        tree,
      });
      if (next.sha === old.sha && head)
        return { ok: true, sha: head, url: url(head), changed: false, paths };
      const commit = await must<{ sha: string }>(token, `${base}/git/commits`, "POST", {
        message: input.message,
        tree: next.sha,
        parents: [parent],
      });
      const moved =
        head || seeded
          ? await api(token, `${base}/git/refs/heads/${input.branch}`, {
              method: "PATCH",
              body: { sha: commit.sha, force: false },
              missing: [409, 422],
            })
          : await api(token, `${base}/git/refs`, {
              method: "POST",
              body: { ref: `refs/heads/${input.branch}`, sha: commit.sha },
              missing: [409, 422],
            });
      // Someone pushed while we were writing.
      if (!moved)
        return { ok: false, code: "BRANCH_MOVED", head: (await headOf(input.branch)) ?? parent };
      return { ok: true, sha: commit.sha, url: url(commit.sha), changed: true, paths };
    },
  };
}
