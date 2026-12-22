/**
 * The build job (ARCHITECTURE §10, P9-1): a saved version of the project → generated files →
 * the build sandbox → the static site in R2 under `ws/<workspaceId>/builds/<buildId>/`.
 * Only generated code and the project's own files go into the sandbox; nothing else leaves here.
 */
import type { CompileOutput } from "@zerocanvas/compiler-wasm";
import type { Build, WorkspaceRepos } from "@zerocanvas/db";
import type { ProjectDocument } from "@zerocanvas/model";
import type { BuildError, BuildOptions, BuildResult } from "@zerocanvas/protocol";
import { readTar, type TarSource, textFile, writeTar } from "./tar.ts";

/** The parts of R2 the job uses. */
export type BuildFiles = {
  get(
    key: string,
  ): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; body: ReadableStream<Uint8Array> } | null>;
  head(key: string): Promise<{ size: number } | null>;
  put(key: string, value: ReadableStream<Uint8Array> | string): Promise<unknown>;
};

export type BuildDeps = {
  repos: WorkspaceRepos;
  files: BuildFiles;
  /** The sandbox of one build (its own container). */
  sandbox: (buildId: string) => {
    build(source: ReadableStream<Uint8Array>, options: BuildOptions): Promise<BuildResult>;
  };
  openSnapshot: (bytes: Uint8Array) => ProjectDocument;
  compile: (doc: ProjectDocument) => CompileOutput;
  /** R2 needs to know a stream's length; Workers have `FixedLengthStream` for that. */
  sized?: (body: ReadableStream<Uint8Array>, size: number) => ReadableStream<Uint8Array>;
};

export const buildPrefix = (workspaceId: string, buildId: string) =>
  `ws/${workspaceId}/builds/${buildId}`;

/** A failure the user can read about; anything else is ours and is retried. */
export class BuildFailed extends Error {
  constructor(readonly code: BuildError) {
    super(code);
  }
}

/**
 * The plain phishing case (SECURITY "Temp links hosting"): a page on our domain that collects
 * passwords or card numbers. Disguised ones are what reports and takedowns are for.
 */
export const asksForCredentials = (html: string): boolean =>
  /<input\b[^>]*\s(?:type\s*=\s*["']?password|autocomplete\s*=\s*["']?(?:cc-|current-password))/i.test(
    html,
  );

/**
 * Runs one queued build. Returns null when there is nothing to do (already built, or taken by
 * another delivery of the same message). Throws when our side failed: the build is back in the
 * queue and the message should be retried.
 */
export async function runBuild(deps: BuildDeps, buildId: string): Promise<Build | null> {
  const { repos } = deps;
  const build = await repos.builds.claim(buildId);
  if (!build) return null;
  try {
    return await repos.builds.finish(buildId, await buildSite(deps, build));
  } catch (e) {
    if (e instanceof BuildFailed) return repos.builds.finish(buildId, { error: e.code });
    await repos.builds.release(buildId);
    throw e;
  }
}

/** The generated project at a saved version: its code, and its images from R2. */
export async function generate(
  { repos, files, openSnapshot, compile }: Omit<BuildDeps, "sandbox" | "sized">,
  at: { projectId: string; revisionId: string },
) {
  const ws = repos.workspaceId;
  const project = await repos.projects.get(at.projectId);
  const revision = project && (await repos.revisions.get(project.id, at.revisionId));
  const snapshot = revision?.snapshotKey && (await files.get(`ws/${ws}/${revision.snapshotKey}`));
  if (!project || !snapshot) throw new BuildFailed("REVISION_MISSING");

  const doc = openSnapshot(new Uint8Array(await snapshot.arrayBuffer()));
  const output = compile(doc);
  const assets: (TarSource & { body: () => Promise<ReadableStream<Uint8Array>> })[] = [];
  for (const asset of output.assets) {
    // The workspace prefix is added here: a document can't name another tenant's files.
    const key = `ws/${ws}/${asset.key}`;
    const size = (await files.head(key))?.size;
    if (size === undefined) throw new BuildFailed("ASSET_MISSING");
    assets.push({
      path: asset.path,
      size,
      body: async () => {
        const object = await files.get(key);
        if (!object) throw new BuildFailed("ASSET_MISSING");
        return object.body;
      },
    });
  }

  return { project, doc, code: output.files, assets };
}

async function buildSite(deps: BuildDeps, build: Build) {
  const { repos, files } = deps;
  const { project, doc, code, assets } = await generate(deps, build);
  const source = [...Object.entries(code).map(([path, text]) => textFile(path, text)), ...assets];
  const result = await deps
    .sandbox(build.id)
    .build(writeTar(source), { framework: project.framework });
  const prefix = buildPrefix(repos.workspaceId, build.id);
  await files.put(`${prefix}/build.log`, result.log);
  // So that a comment on the site (P9-3) lands on its page in the editor.
  await files.put(
    `${prefix}/pages.json`,
    JSON.stringify(doc.pages.map((p) => ({ id: p.id, path: p.path }))),
  );
  if (!result.ok) {
    if (result.code === "UNAVAILABLE") throw new Error("The build sandbox is unavailable");
    throw new BuildFailed(result.code);
  }

  let count = 0;
  let bytes = 0;
  let received = 0;
  for await (const file of readTar(result.site)) {
    received++;
    // Paths come out of the sandbox, so they are not trusted.
    if (!/^[^/\\][^\\]*$/.test(file.path) || file.path.split("/").includes("..")) continue;
    const key = `${prefix}/site/${file.path}`;
    if (file.path.endsWith(".html")) {
      const text = await new Response(file.body).text();
      if (asksForCredentials(text)) throw new BuildFailed("ASKS_FOR_PASSWORD");
      await files.put(key, text);
    } else await files.put(key, deps.sized ? deps.sized(file.body, file.size) : file.body);
    count++;
    bytes += file.size;
  }
  // The sandbox counts the site before archiving it. A gap is the sandbox's fault, not the
  // project's, so this is retried like an unavailable sandbox instead of going live incomplete.
  if (received !== result.files)
    throw new Error(`The build sandbox returned ${received} of ${result.files} files`);
  if (!count) throw new BuildFailed("BUILD_FAILED");
  console.info("Site built", { buildId: build.id, ms: result.ms, files: count, bytes });
  return { files: count, bytes };
}
