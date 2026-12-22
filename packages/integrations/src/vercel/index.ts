/**
 * Vercel (PRD F20, P9-5). A workspace connects one Vercel account or team. No token is stored:
 * Vercel's last an hour and are requested when needed. A site gets there in one of two ways: its
 * files are uploaded and deployed, or its GitHub repository is linked once and Vercel deploys
 * every commit.
 */

export type VercelConfig = {
  clientId: string;
  clientSecret: string;
  /** The integration's URL slug. */
  slug: string;
  fetch?: typeof fetch;
};

/** From the secrets in docs/runbooks/vercel-setup.md; null until all of them are set. */
export function vercelConfig(env: Record<string, unknown>): VercelConfig | null {
  const value = (name: string) => {
    const v = env[`VERCEL_INTEGRATION_${name}`];
    return typeof v === "string" ? v : "";
  };
  const config = {
    clientId: value("CLIENT_ID"),
    clientSecret: value("CLIENT_SECRET"),
    slug: value("SLUG"),
  };
  return Object.values(config).every(Boolean) ? config : null;
}

/**
 * Only ever the one `connect` returned: our own secret opens any account that installed the
 * integration, so an id from a URL or a request would open someone else's.
 */
export type VercelAccount = { teamId: string | null; configurationId: string };

export type VercelDeployment = {
  id: string;
  state: "building" | "ready" | "failed" | "canceled";
  /** The site's public address. Null until it is live. */
  url: string | null;
  error: string | null;
};

export class VercelError extends Error {
  constructor(
    readonly status: number,
    /** Vercel's own error code, such as `forbidden`. */
    readonly code: string,
    path: string,
  ) {
    // Never the response body: it can quote the request.
    super(`Vercel answered ${status} (${code}) for ${path}`);
  }
  /** The user removed the integration on Vercel. */
  get disconnected(): boolean {
    return this.code === "invalid_grant" || this.status === 401;
  }
}

const API = "https://api.vercel.com";
const UPLOADS_AT_ONCE = 8;

const STATES: Record<string, VercelDeployment["state"]> = {
  READY: "ready",
  ERROR: "failed",
  BLOCKED: "failed",
  CANCELED: "canceled",
};

type ApiDeployment = {
  id?: string;
  uid?: string;
  readyState: string;
  alias?: string[];
  url?: string | null;
  errorMessage?: string | null;
};

function toDeployment(d: ApiDeployment): VercelDeployment {
  const state = STATES[d.readyState] ?? "building";
  // The alias, not `url`: Vercel can keep a deployment's own address private.
  const host = d.alias?.[0] ?? d.url;
  return {
    id: d.id ?? d.uid ?? "",
    state,
    url: state === "ready" && host ? `https://${host}` : null,
    error: state === "failed" ? (d.errorMessage ?? "The build failed on Vercel.") : null,
  };
}

async function failure(res: Response, path: string): Promise<VercelError> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
  return new VercelError(res.status, body?.error?.code ?? "unknown", path);
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Make one per request or job: Workers can't share a pending token request between them. */
export function vercel(config: VercelConfig) {
  const send = config.fetch ?? fetch;
  const tokens = new Map<string, { token: Promise<string>; until: number }>();

  async function oauth(fields: Record<string, string>): Promise<Response> {
    return send(`${API}/v2/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...fields,
      }).toString(),
    });
  }

  /** One request serves every call until the token is close to expiring. */
  function tokenFor({ configurationId: id }: VercelAccount): Promise<string> {
    const known = tokens.get(id);
    if (known && known.until > Date.now()) return known.token;
    const entry = { token: Promise.resolve(""), until: Number.POSITIVE_INFINITY };
    entry.token = (async () => {
      const res = await oauth({ grant_type: "client_credentials", installation_id: id });
      if (!res.ok) throw await failure(res, "/v2/oauth/access_token");
      const body = (await res.json()) as { access_token: string; expires_in: number };
      entry.until = Date.now() + (body.expires_in - 300) * 1000;
      return body.access_token;
    })();
    tokens.set(id, entry);
    entry.token.catch(() => tokens.delete(id));
    return entry.token;
  }

  async function call(
    account: VercelAccount,
    path: string,
    init: {
      method?: string;
      body?: string | Uint8Array<ArrayBuffer>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const url = new URL(path, API);
    if (account.teamId) url.searchParams.set("teamId", account.teamId);
    const res = await send(url, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${await tokenFor(account)}`, ...init.headers },
      body: init.body,
    });
    if (res.ok) return res;
    throw await failure(res, url.pathname);
  }
  const json = async <T>(account: VercelAccount, path: string, body?: unknown): Promise<T> => {
    const init = body
      ? {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }
      : {};
    return (await (await call(account, path, init)).json()) as T;
  };
  const at = (id: string) => encodeURIComponent(id);

  return {
    connectUrl: (state: string) =>
      `https://vercel.com/integrations/${config.slug}/new?state=${encodeURIComponent(state)}`,

    /** Null when the code isn't valid (it works once). */
    async connect(input: { code: string; redirectUri: string }): Promise<VercelAccount | null> {
      const res = await oauth({ code: input.code, redirect_uri: input.redirectUri });
      if (!res.ok) {
        const error = await failure(res, "/v2/oauth/access_token");
        if (error.code === "invalid_grant") return null;
        throw error;
      }
      const body = (await res.json()) as { installation_id: string; team_id: string | null };
      return { teamId: body.team_id, configurationId: body.installation_id };
    },

    /** Removes the integration from the account, which ends our access. */
    async disconnect(account: VercelAccount): Promise<void> {
      // A fresh token, so an integration already removed on Vercel is recognized as removed.
      tokens.delete(account.configurationId);
      await call(account, `/v1/integrations/configuration/${at(account.configurationId)}`, {
        method: "DELETE",
      }).catch((e) => {
        // Already removed on Vercel's side.
        const gone =
          e instanceof VercelError && (e.code === "invalid_grant" || [404, 410].includes(e.status));
        if (!gone) throw e;
      });
      tokens.delete(account.configurationId);
    },

    /** Uploads the files and starts a production deployment. `project` is created if it's new. */
    async deploy(
      account: VercelAccount,
      input: {
        project: string;
        framework: "nextjs" | "astro";
        files: Record<string, string | Uint8Array>;
      },
    ): Promise<VercelDeployment> {
      const waiting = Object.entries(input.files);
      const files: { file: string; sha: string; size: number }[] = [];
      const worker = async () => {
        for (let next = waiting.pop(); next; next = waiting.pop()) {
          const [file, content] = next;
          const body = new Uint8Array(
            typeof content === "string" ? new TextEncoder().encode(content) : content,
          );
          const sha = hex(await crypto.subtle.digest("SHA-1", body));
          await call(account, "/v2/files", {
            method: "POST",
            body,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(body.length),
              "x-vercel-digest": sha,
            },
          });
          files.push({ file, sha, size: body.length });
        }
      };
      await Promise.all(Array.from({ length: UPLOADS_AT_ONCE }, worker));
      return toDeployment(
        await json<ApiDeployment>(account, "/v13/deployments?skipAutoDetectionConfirmation=1", {
          name: input.project,
          target: "production",
          files: files.sort((a, b) => (a.file < b.file ? -1 : 1)),
          projectSettings: { framework: input.framework },
        }),
      );
    },

    /** A project that deploys every commit of a GitHub repository. */
    async linkRepository(
      account: VercelAccount,
      input: { project: string; framework: "nextjs" | "astro"; repository: string },
    ): Promise<{ projectId: string }> {
      const made = await json<{ id: string }>(account, "/v11/projects", {
        name: input.project,
        framework: input.framework,
        gitRepository: { type: "github", repo: input.repository },
      });
      return { projectId: made.id };
    },

    /** Deploys a commit that was there before the repository was linked. */
    async deployCommit(
      account: VercelAccount,
      input: { projectId: string; repository: string; branch: string; sha: string },
    ): Promise<VercelDeployment> {
      const [org, repo] = input.repository.split("/");
      return toDeployment(
        await json<ApiDeployment>(account, "/v13/deployments", {
          name: repo,
          project: input.projectId,
          target: "production",
          gitSource: { type: "github", org, repo, ref: input.branch, sha: input.sha },
        }),
      );
    },

    /** The deployment Vercel started for a commit; null until it has. */
    async forCommit(
      account: VercelAccount,
      input: { projectId: string; sha: string },
    ): Promise<VercelDeployment | null> {
      const { deployments } = await json<{ deployments: ApiDeployment[] }>(
        account,
        `/v7/deployments?projectId=${at(input.projectId)}&sha=${at(input.sha)}&limit=1`,
      );
      const id = deployments[0]?.uid ?? deployments[0]?.id;
      return id ? this.deployment(account, id) : null;
    },

    async deployment(account: VercelAccount, id: string): Promise<VercelDeployment> {
      return toDeployment(await json<ApiDeployment>(account, `/v13/deployments/${at(id)}`));
    },

    /** Build output so far, oldest first. */
    async logs(account: VercelAccount, id: string): Promise<string[]> {
      const events = await json<{ type: string; text?: string }[]>(
        account,
        `/v3/deployments/${at(id)}/events?builds=1&limit=-1`,
      );
      return events
        .filter((e) => ["command", "stdout", "stderr", "fatal"].includes(e.type) && e.text)
        .map((e) => e.text ?? "");
    },
  };
}
