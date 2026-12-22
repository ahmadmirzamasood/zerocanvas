/** Queue messages (`JOBS`) and what a build can fail with (P9-1). */
import { z } from "zod";

const id = z.uuid();

export const jobMessage = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("build"), workspaceId: id, buildId: id }),
  z.strictObject({ type: z.literal("publish"), workspaceId: id, runId: id }),
  /** Account deletion (P10-5): delete a deleted workspace's files under `ws/<id>/` in R2. */
  z.strictObject({ type: z.literal("purge"), workspaceId: id }),
]);
export type JobMessage = z.infer<typeof jobMessage>;

export const BUILD_ERRORS = {
  REVISION_MISSING: "That version of the project isn't available anymore. Try again.",
  ASSET_MISSING: "An image used on the site is missing. Replace it, then try again.",
  BUILD_FAILED: "The site didn't build. Try again, and tell us if it keeps happening.",
  TIMEOUT: "The site took longer than 5 minutes to build, so we stopped it.",
  ASKS_FOR_PASSWORD:
    "Temporary links can't host pages that ask for a password or card number. Remove that form, then try again.",
  OUTPUT_TOO_LARGE: "The built site is too large to host. Use smaller images, then try again.",
  UNAVAILABLE: "Builds aren't working right now. Try again in a few minutes.",
} as const;
export type BuildError = keyof typeof BUILD_ERRORS;

export function buildErrorMessage(code: string | null): string {
  return BUILD_ERRORS[code as BuildError] ?? BUILD_ERRORS.BUILD_FAILED;
}

/** What the jobs worker asks the build sandbox for, and what it gets back (Durable Object RPC). */
export type BuildOptions = {
  framework: "nextjs" | "astro";
  /** Wall-clock limit for install and build; the sandbox caps it at 5 minutes. */
  timeoutMs?: number;
};
export type SandboxFailure = "TIMEOUT" | "BUILD_FAILED" | "OUTPUT_TOO_LARGE" | "UNAVAILABLE";
export type BuildResult =
  | {
      ok: true;
      /** The static site as a tar archive. */
      site: ReadableStream<Uint8Array>;
      files: number;
      bytes: number;
      ms: number;
      log: string;
    }
  | { ok: false; code: SandboxFailure; ms: number; log: string };
