import type { CompileOutput } from "@zerocanvas/compiler-wasm";
import { type Build, forWorkspace, type WorkspaceRepos, workspacesRepo } from "@zerocanvas/db";
import { createTestDb, insertTestUser, type TestDb } from "@zerocanvas/db/testing";
import type { ProjectDocument } from "@zerocanvas/model";
import type { BuildResult } from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asksForCredentials, type BuildDeps, runBuild } from "./build.ts";
import { readTar, textFile, writeTar } from "./tar.ts";

let t: TestDb;
let repos: WorkspaceRepos;
let projectId: string;
let revisionId: string;
const stored = new Map<string, string>();

beforeAll(async () => {
  t = await createTestDb();
  await insertTestUser(t.d1, { id: "ann", email: "ann@example.com" });
  const ws = await workspacesRepo(t.db).ensurePersonal({ userId: "ann", name: "Ann" });
  repos = forWorkspace(t.db, ws.id);
  projectId = (
    await repos.projects.create({
      name: "Site",
      framework: "astro",
      templateId: "blank",
      createdBy: "ann",
    })
  ).id;
  const revision = await repos.revisions.record({
    projectId,
    frontiers: [],
    snapshotKey: "snap.loro",
    authorKind: "user",
    authorIds: ["ann"],
    changeCount: 1,
    summary: null,
  });
  revisionId = revision?.id ?? "";
  stored.set(`ws/${ws.id}/snap.loro`, "snapshot");
  stored.set(`ws/${ws.id}/assets/a.png`, "pixels");
  stored.set("ws/other/assets/secret.png", "not yours");
}, 60_000);
afterAll(() => t?.dispose());

const output = (assets: CompileOutput["assets"] = []): CompileOutput => ({
  files: { "package.json": "{}", "src/pages/index.astro": "<h1>Hi</h1>" },
  spans: [],
  css: {},
  assets,
});

const site = (...paths: string[]): BuildResult => ({
  ok: true,
  site: writeTar(paths.map((p) => textFile(p, `file ${p}`))),
  files: paths.length,
  bytes: 1,
  ms: 5,
  log: "built",
});

let sent: Record<string, string> = {};
const deps = (result: () => BuildResult, compiled = output()): BuildDeps => ({
  repos,
  files: {
    async get(key) {
      const v = stored.get(key);
      const r = v === undefined ? null : new Response(v);
      return r && { arrayBuffer: () => r.arrayBuffer(), body: r.body as ReadableStream };
    },
    async head(key) {
      const v = stored.get(key);
      return v === undefined ? null : { size: v.length };
    },
    async put(key, value) {
      stored.set(key, await new Response(value).text());
    },
  },
  sandbox: () => ({
    async build(source, options) {
      expect(options.framework).toBe("astro");
      sent = {};
      for await (const e of readTar(source)) sent[e.path] = await new Response(e.body).text();
      return result();
    },
  }),
  openSnapshot: () => ({ pages: [{ id: "home", path: "/" }] }) as ProjectDocument,
  compile: () => compiled,
});

async function queue(revision = revisionId): Promise<Build> {
  const b = await repos.builds.create({ projectId, revisionId: revision, createdBy: "ann" }, 99);
  return b as Build;
}

describe("build job", () => {
  it("sends the generated files and assets, and stores the site under the build", async () => {
    const build = await queue();
    const asset = { assetId: "a", key: "assets/a.png", path: "public/images/a.png" };
    const done = await runBuild(
      deps(() => site("index.html", "_astro/x.css"), output([asset])),
      build.id,
    );
    expect(done).toMatchObject({ status: "ready", files: 2 });
    expect(sent).toEqual({
      "package.json": "{}",
      "src/pages/index.astro": "<h1>Hi</h1>",
      "public/images/a.png": "pixels",
    });
    const prefix = `ws/${repos.workspaceId}/builds/${build.id}`;
    expect(stored.get(`${prefix}/site/_astro/x.css`)).toBe("file _astro/x.css");
    expect(stored.get(`${prefix}/build.log`)).toBe("built");
    expect(
      await runBuild(
        deps(() => site("index.html")),
        build.id,
      ),
    ).toBeNull();
  });

  it("never writes outside the build, whatever the sandbox returns", async () => {
    const build = await queue();
    const before = new Set(stored.keys());
    await runBuild(
      deps(() => site("../../x", "/abs", "a/../../y", "b\\..\\z", "ok.html")),
      build.id,
    );
    const added = [...stored.keys()].filter((k) => !before.has(k));
    const prefix = `ws/${repos.workspaceId}/builds/${build.id}/`;
    expect(added.sort()).toEqual([
      `${prefix}build.log`,
      `${prefix}pages.json`,
      `${prefix}site/ok.html`,
    ]);
  });

  it("retries rather than publish a site that arrived with files missing (P9-1b)", async () => {
    for (const arrived of [["index.html"], []]) {
      const build = await queue();
      const incomplete = () => ({ ...site(...arrived), files: 3 }) as BuildResult;
      await expect(runBuild(deps(incomplete), build.id)).rejects.toThrow(
        `${arrived.length} of 3 files`,
      );
      expect((await repos.builds.get(build.id))?.status).not.toBe("ready");
    }
  });

  it("can't read another workspace's files", async () => {
    const build = await queue();
    const asset = { assetId: "a", key: "other/assets/secret.png", path: "public/s.png" };
    const done = await runBuild(
      deps(() => site("index.html"), output([asset])),
      build.id,
    );
    expect(done).toMatchObject({ status: "failed", error: "ASSET_MISSING" });
  });

  it("refuses pages that ask for a password or card number", async () => {
    const bad = [
      '<input type="password">',
      "<input name=x TYPE=password>",
      '<input\n autocomplete="cc-number">',
    ];
    for (const html of bad) expect(asksForCredentials(html)).toBe(true);
    for (const html of [
      '<input type="email">',
      "<p>type=password</p>",
      '<input placeholder="password">',
    ])
      expect(asksForCredentials(html)).toBe(false);
  });

  it("records why a build failed", async () => {
    for (const code of ["BUILD_FAILED", "TIMEOUT", "OUTPUT_TOO_LARGE"] as const) {
      const build = await queue();
      const done = await runBuild(
        deps(() => ({ ok: false, code, ms: 1, log: "error: nope" })),
        build.id,
      );
      expect(done).toMatchObject({ status: "failed", error: code });
    }
    const missing = await queue("0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b");
    expect(
      await runBuild(
        deps(() => site("a")),
        missing.id,
      ),
    ).toMatchObject({
      error: "REVISION_MISSING",
    });
  });

  it("puts the build back in the queue when the sandbox is down", async () => {
    const build = await queue();
    const down = deps(() => ({ ok: false, code: "UNAVAILABLE", ms: 1, log: "" }));
    await expect(runBuild(down, build.id)).rejects.toThrow("unavailable");
    expect((await repos.builds.get(build.id))?.status).toBe("queued");
    expect(
      await runBuild(
        deps(() => site("index.html")),
        build.id,
      ),
    ).toMatchObject({
      status: "ready",
    });
  });
});
