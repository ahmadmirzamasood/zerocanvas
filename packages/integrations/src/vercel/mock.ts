/** A Vercel that lives in memory, for tests and local development without an account. */
import { createHash } from "node:crypto";

type Deployment = {
  id: string;
  name: string;
  readyState: string;
  alias: string[];
  url: string;
  errorMessage: string | null;
  files: Record<string, string>;
  sha?: string;
  projectId: string;
  body: Record<string, unknown>;
};

export function mockVercel(teamId: string | null = "team_1") {
  const uploads = new Map<string, string>();
  const deployments: Deployment[] = [];
  const projects: { id: string; name: string; repo?: string }[] = [];
  const used = new Set<string>();
  const tokenRequests: number[] = [];
  let connected = true;
  const reply = (status: number, body: unknown = {}) => Response.json(body, { status });
  const refuse = (status: number, code: string) =>
    reply(status, { error: { code, message: "Bearer vca_secret was refused" } });
  const add = (name: string, over: Partial<Deployment>): Deployment => {
    const n = deployments.length + 1;
    const made: Deployment = {
      id: `dpl_${n}`,
      name,
      readyState: "QUEUED",
      alias: [`${name}.vercel.app`],
      url: `${name}-${n}.vercel.app`,
      errorMessage: null,
      files: {},
      projectId: name,
      body: {},
      ...over,
    };
    deployments.unshift(made);
    return made;
  };

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const { pathname: path } = url;
    if (path === "/v2/oauth/access_token") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "client_credentials") {
        if (!connected || form.get("installation_id") !== "icfg_1")
          return refuse(400, "invalid_grant");
        tokenRequests.push(Date.now());
        return reply(200, { access_token: "vca_secret", expires_in: 3600 });
      }
      const code = form.get("code") ?? "";
      if (code !== "good" || used.has(code)) return refuse(400, "invalid_grant");
      used.add(code);
      return reply(200, { access_token: "unused", installation_id: "icfg_1", team_id: teamId });
    }
    if (!connected || headers.get("authorization") !== "Bearer vca_secret")
      return refuse(403, "forbidden");
    if (url.searchParams.get("teamId") !== teamId) return refuse(403, "forbidden");
    if (path === "/v1/integrations/configuration/icfg_1" && init?.method === "DELETE") {
      connected = false;
      return new Response(null, { status: 204 });
    }
    if (path === "/v2/files") {
      const bytes = Buffer.from(init?.body as Uint8Array);
      const sha = createHash("sha1").update(bytes).digest("hex");
      if (sha !== headers.get("x-vercel-digest")) return refuse(400, "bad_digest");
      uploads.set(sha, bytes.toString("latin1"));
      return reply(200);
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (path === "/v13/deployments" && body.gitSource) {
      const linked = projects.find((p) => p.id === body.project);
      const { org, repo, sha } = body.gitSource;
      if (linked?.repo !== `${org}/${repo}`) return refuse(400, "repo_not_found");
      return reply(200, add(linked.name, { projectId: linked.id, sha, body }));
    }
    if (path === "/v13/deployments") {
      const files: Record<string, string> = {};
      for (const f of body.files as { file: string; sha: string }[]) {
        const content = uploads.get(f.sha);
        if (content === undefined) return refuse(400, "missing_files");
        files[f.file] = content;
      }
      return reply(200, add(body.name, { files, body }));
    }
    if (path === "/v11/projects") {
      if (projects.some((p) => p.name === body.name)) return refuse(409, "conflict");
      const made = { id: `prj_${projects.length + 1}`, name: body.name };
      projects.push({ ...made, repo: body.gitRepository?.repo });
      return reply(200, made);
    }
    if (path === "/v7/deployments") {
      const q = url.searchParams;
      const found = deployments.filter(
        (d) => d.projectId === q.get("projectId") && d.sha === q.get("sha"),
      );
      return reply(200, {
        deployments: found.map((d) => ({ uid: d.id, readyState: d.readyState })),
      });
    }
    const one = /^\/v(?:13|3)\/deployments\/([^/]+)(\/events)?$/.exec(path);
    const found = deployments.find((d) => d.id === one?.[1]);
    if (!found) return refuse(404, "not_found");
    if (one?.[2])
      return reply(200, [
        { type: "deployment-state" },
        { type: "command", text: "npm run build" },
        { type: "stdout", text: "Compiled" },
      ]);
    return reply(200, found);
  };

  return {
    fetch: handler as typeof fetch,
    deployments,
    projects,
    tokenRequests,
    finish(id: string, readyState = "READY", errorMessage: string | null = null) {
      const d = deployments.find((x) => x.id === id);
      if (d) Object.assign(d, { readyState, errorMessage });
    },
    /** What Vercel does when a linked repository gets a commit. */
    commit: (projectId: string, sha: string) => add("linked", { projectId, sha }),
  };
}
