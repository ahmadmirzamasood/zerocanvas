/**
 * A GitHub that lives in memory, for tests and local development without an account. It follows
 * the git rules that matter: commits have parents, refs only move forward, and an empty
 * repository takes its first commit through the Contents API.
 */
type Commit = { tree: Record<string, string>; parents: string[]; message: string };
export type MockRepo = {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  /** GitHub login → permission. */
  access: Record<string, "admin" | "write" | "read">;
  branches: Record<string, string>;
};

export function mockGitHub(login = "octocat") {
  const repos: MockRepo[] = [];
  const commits = new Map<string, Commit>();
  const trees = new Map<string, Record<string, string>>();
  const blobs = new Map<string, string>();
  /** Every installation token handed out, with what it was limited to. */
  const grants = new Map<string, { repository_ids: number[]; permissions: object }>();
  const requests: string[] = [];
  let n = 0;
  const id = (kind: string) => `${kind}${(++n).toString(16).padStart(39, "0")}`;
  const treeId = (tree: Record<string, string>) => {
    const same = [...trees].find(([, t]) => JSON.stringify(t) === JSON.stringify(tree));
    const sha = same?.[0] ?? id("a");
    trees.set(sha, tree);
    return sha;
  };
  /** As in git, the same content has the same id. */
  const blobId = (text: string) => {
    const sha = [...blobs].find(([, t]) => t === text)?.[0] ?? id("b");
    blobs.set(sha, text);
    return sha;
  };
  const sorted = (tree: Record<string, string>) =>
    Object.fromEntries(Object.entries(tree).sort(([a], [b]) => (a < b ? -1 : 1)));
  const descends = (sha: string, from: string): boolean =>
    sha === from || (commits.get(sha)?.parents ?? []).some((p) => descends(p, from));
  const commit = (tree: Record<string, string>, parents: string[], message: string) => {
    const sha = id("c");
    commits.set(sha, { tree: sorted(tree), parents, message });
    return sha;
  };

  const reply = (status: number, body: unknown = {}) => Response.json(body, { status });
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
    const path = url.pathname;
    requests.push(`${method} ${path}`);
    if (path === "/login/oauth/access_token")
      return reply(200, body.code === "good" ? { access_token: "user" } : { error: "bad_code" });
    if (token === "user") {
      if (path === "/user") return reply(200, { login });
      if (path === "/user/installations") return reply(200, { installations: [{ id: 7 }] });
      if (path === "/user/installations/7/repositories")
        return reply(200, {
          repositories: repos.map((r) => ({
            ...r,
            permissions: { push: ["admin", "write"].includes(r.access[login] ?? "") },
          })),
        });
      return reply(404);
    }
    if (path === "/app/installations/7/access_tokens") {
      if (token.split(".").length !== 3) return reply(401);
      const made = id("ghs_");
      grants.set(made, body);
      return reply(201, { token: made });
    }
    const grant = grants.get(token);
    if (!grant) return reply(401);
    const byId = /^\/repositories\/(\d+)$/.exec(path);
    const at = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(path);
    const repo = repos.find((r) => (byId ? r.id === Number(byId[1]) : r.full_name === at?.[1]));
    if (!repo || !grant.repository_ids.includes(repo.id)) return reply(404);
    if (byId) return reply(200, repo);
    const rest = at?.[2] ?? "";
    const empty = Object.keys(repo.branches).length === 0;

    const who = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (who) return reply(200, { permission: repo.access[who[1] ?? ""] ?? "none" });
    const contents = /^\/contents\/(.+)$/.exec(rest);
    if (contents && method === "PUT") {
      const blob = id("b");
      blobs.set(blob, atob(body.content));
      const sha = commit({ [contents[1] ?? ""]: blob }, [], body.message);
      repo.branches[body.branch] = sha;
      return reply(201, { commit: { sha } });
    }
    if (empty) return reply(409);
    const ref = /^\/git\/refs?\/heads\/(.+)$/.exec(rest);
    if (ref) {
      const name = ref[1] ?? "";
      const head = repo.branches[name];
      if (!head) return reply(method === "GET" ? 404 : 422);
      if (method === "PATCH") {
        if (!body.force && !descends(body.sha, head)) return reply(422);
        repo.branches[name] = body.sha;
      }
      return reply(200, { object: { sha: repo.branches[name] } });
    }
    if (rest === "/git/refs") {
      const name = String(body.ref).replace("refs/heads/", "");
      if (repo.branches[name]) return reply(422);
      repo.branches[name] = body.sha;
      return reply(201, { object: { sha: body.sha } });
    }
    if (rest === "/git/blobs") return reply(201, { sha: blobId(atob(body.content)) });
    if (rest === "/git/trees") {
      const tree = { ...trees.get(body.base_tree) };
      for (const e of body.tree as { path: string; sha?: string | null; content?: string }[]) {
        if (e.sha === null) {
          if (!tree[e.path]) return reply(422);
          delete tree[e.path];
        } else if (e.sha) tree[e.path] = e.sha;
        else tree[e.path] = blobId(e.content ?? "");
      }
      return reply(201, { sha: treeId(sorted(tree)) });
    }
    const tree = /^\/git\/trees\/(\w+)$/.exec(rest);
    if (tree)
      return reply(200, {
        tree: Object.entries(trees.get(tree[1] ?? "") ?? {}).map(([p, sha]) => ({
          path: p,
          type: "blob",
          sha,
        })),
      });
    if (rest === "/git/commits") {
      const sha = commit(trees.get(body.tree) ?? {}, body.parents, body.message);
      return reply(201, { sha });
    }
    const known = commits.get(/^\/git\/commits\/(\w+)$/.exec(rest)?.[1] ?? "");
    if (known) return reply(200, { tree: { sha: treeId(known.tree) } });
    return reply(404);
  };

  return {
    fetch: handler as typeof fetch,
    requests,
    grants,
    addRepo(repo: Partial<MockRepo> = {}): MockRepo {
      const made: MockRepo = {
        id: 100 + repos.length,
        full_name: `${login}/site`,
        private: true,
        default_branch: "main",
        access: { [login]: "admin" },
        branches: {},
        ...repo,
      };
      repos.push(made);
      return made;
    },
    /** A commit by someone else, on top of the branch. */
    outsideCommit(repo: MockRepo, branch: string, files: Record<string, string>): string {
      const head = repo.branches[branch];
      const tree = { ...(head ? commits.get(head)?.tree : {}) };
      for (const [path, text] of Object.entries(files)) {
        const sha = id("b");
        blobs.set(sha, text);
        tree[path] = sha;
      }
      const sha = commit(tree, head ? [head] : [], "outside");
      repo.branches[branch] = sha;
      return sha;
    },
    files(repo: MockRepo, branch: string): Record<string, string> {
      const tree = commits.get(repo.branches[branch] ?? "")?.tree ?? {};
      return Object.fromEntries(Object.entries(tree).map(([p, b]) => [p, blobs.get(b) ?? ""]));
    },
    log(repo: MockRepo, branch: string): string[] {
      const out: string[] = [];
      for (let sha = repo.branches[branch]; sha; sha = commits.get(sha)?.parents[0])
        out.push(commits.get(sha)?.message ?? "");
      return out;
    },
  };
}
