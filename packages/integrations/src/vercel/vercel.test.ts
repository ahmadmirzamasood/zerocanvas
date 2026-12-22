import { describe, expect, it, vi } from "vitest";
import { type VercelAccount, VercelError, vercel } from "./index.ts";
import { mockVercel } from "./mock.ts";

async function setup(teamId: string | null = "team_1") {
  const mock = mockVercel(teamId);
  const api = vercel({ clientId: "a", clientSecret: "b", slug: "zerocanvas", fetch: mock.fetch });
  const account = (await api.connect({
    code: "good",
    redirectUri: "https://app/cb",
  })) as VercelAccount;
  return { mock, api, account };
}
const site = { project: "my-site", framework: "nextjs" as const };

describe("Vercel", () => {
  it("connects an account or a team once per code, and disconnects", async () => {
    for (const team of ["team_1", null]) {
      const { api, account } = await setup(team);
      expect(account).toEqual({ teamId: team, configurationId: "icfg_1" });
      expect(await api.connect({ code: "good", redirectUri: "https://app/cb" })).toBeNull();
      await api.disconnect(account);
      await expect(api.deployment(account, "dpl_1")).rejects.toBeInstanceOf(VercelError);
      await api.disconnect(account); // Already removed: not an error.
    }
  });

  it("deploys files to production and reports the public address once live", async () => {
    const { mock, api, account } = await setup();
    const files = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`app/${i}.tsx`, `page ${i} é`]),
    );
    const image = new Uint8Array([1, 2, 255]);
    const started = await api.deploy(account, {
      ...site,
      files: { ...files, "public/a.png": image },
    });
    expect(started).toMatchObject({ state: "building", url: null });
    const [sent] = mock.deployments;
    expect(Object.keys(sent?.files ?? {})).toHaveLength(21);
    expect(sent?.files["public/a.png"]).toBe(String.fromCharCode(1, 2, 255));
    expect(sent?.body).toMatchObject({
      target: "production",
      projectSettings: { framework: "nextjs" },
    });
    mock.finish(started.id);
    expect(await api.deployment(account, started.id)).toEqual({
      id: started.id,
      state: "ready",
      url: "https://my-site.vercel.app",
      error: null,
    });
    expect(await api.logs(account, started.id)).toEqual(["npm run build", "Compiled"]);
  });

  it("asks for one token and reuses it until it is close to expiring", async () => {
    const { mock, api, account } = await setup();
    await api.deploy(account, { ...site, files: { a: "1", b: "2", c: "3" } });
    expect(mock.tokenRequests).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 56 * 60_000 });
    await api.deployment(account, "dpl_1");
    vi.useRealTimers();
    expect(mock.tokenRequests).toHaveLength(2);
  });

  it("says why a build failed", async () => {
    const { mock, api, account } = await setup();
    const { id } = await api.deploy(account, { ...site, files: { a: "1" } });
    mock.finish(id, "ERROR", "Command exited with 1");
    expect(await api.deployment(account, id)).toMatchObject({
      state: "failed",
      url: null,
      error: "Command exited with 1",
    });
  });

  it("follows the deployment of a commit in a linked repository", async () => {
    const { mock, api, account } = await setup();
    const { projectId } = await api.linkRepository(account, { ...site, repository: "me/site" });
    expect(mock.projects).toEqual([{ id: projectId, name: "my-site", repo: "me/site" }]);
    expect(await api.forCommit(account, { projectId, sha: "abc" })).toBeNull();
    mock.commit(projectId, "abc");
    expect(await api.forCommit(account, { projectId, sha: "abc" })).toMatchObject({
      state: "building",
    });
  });

  it("never puts Vercel's answer, which can quote the token, in an error", async () => {
    const { api, account } = await setup();
    const error = await api.deployment({ ...account, teamId: "other" }, "dpl_1").catch((e) => e);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });
    expect(String(error)).not.toContain("vca_secret");
  });

  it("deploys a commit that was pushed before the repository was linked", async () => {
    const { api, account } = await setup();
    const repository = "octocat/site";
    const { projectId } = await api.linkRepository(account, { ...site, repository });
    const commit = { projectId, repository, branch: "main", sha: "c1" };
    expect(await api.forCommit(account, commit)).toBeNull();
    const { id } = await api.deployCommit(account, commit);
    expect((await api.forCommit(account, commit))?.id).toBe(id);
  });
});
