/**
 * One build in one container (ARCHITECTURE §10, SECURITY "Build sandbox", T5). The caller names
 * the Durable Object after the build, sends the generated project as a tar stream and gets the
 * static site back as one. The container starts with no internet, no secrets and no bindings;
 * HTTPS to the allowlisted hosts goes through `BuildEgress`. It is always destroyed: when the
 * site has been read, when a step fails, or when time runs out.
 */
import { DurableObject } from "cloudflare:workers";
import type { BuildOptions, BuildResult, SandboxFailure } from "@zerocanvas/protocol";
import { EGRESS_HOSTS } from "./egress.ts";

const MAX_BUILD_MS = 5 * 60_000;
/** Reading the finished site out of the container. */
const READ_MS = 2 * 60_000;
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024;
const MAX_OUTPUT_FILES = 10_000;
const LOG_CHARS = 64 * 1024;

const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** Everything a build can read from its environment. */
const ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/node",
  LANG: "C.UTF-8",
  CI: "1",
  NO_COLOR: "1",
  NODE_EXTRA_CA_CERTS: CA,
  // Turbopack downloads fonts with its own TLS stack; this makes it trust the same CA.
  NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  ASTRO_TELEMETRY_DISABLED: "1",
  npm_config_update_notifier: "false",
};
/** The platform puts its own variables in the container; builds start without them. */
const CLEAN = ["env", "-i", ...Object.entries(ENV).map(([k, v]) => `${k}=${v}`)];
const OUTPUT = { nextjs: "out", astro: "dist" } as const;

class Timeout extends Error {}

export class BuildSandbox extends DurableObject<Env> {
  async build(source: ReadableStream<Uint8Array>, options: BuildOptions): Promise<BuildResult> {
    const container = this.ctx.container;
    if (!container) return { ok: false, code: "UNAVAILABLE", ms: 0, log: "No container here." };
    // One build per container: a retry never reuses what an earlier attempt left behind.
    if (container.running) await container.destroy();

    const started = Date.now();
    const limit = Math.min(Math.max(options.timeoutMs ?? MAX_BUILD_MS, 1_000), MAX_BUILD_MS);
    let log = "";
    const fail = async (code: SandboxFailure): Promise<BuildResult> => {
      await container.destroy().catch(() => {});
      return { ok: false, code, ms: Date.now() - started, log };
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout()), limit);
    });
    const within = <T>(work: Promise<T>): Promise<T> => {
      // A step interrupted by the deadline rejects later, when the container is destroyed.
      work.catch(() => {});
      return Promise.race([work, deadline]);
    };
    const run = async (cmd: string[], opts: ContainerExecOptions = {}) => {
      const proc = await container.exec(cmd, { user: "node", cwd: "/site", ...opts });
      const out = await proc.output();
      return { code: out.exitCode, text: new TextDecoder().decode(out.stdout) };
    };
    /** A step whose output is kept (the tail of it) for the build log. */
    const step = async (cmd: string[]) => {
      log = tail(`${log}$ ${cmd.join(" ")}\n`);
      const proc = await container.exec([...CLEAN, ...cmd], {
        user: "node",
        cwd: "/site",
        stderr: "combined",
      });
      if (proc.stdout) {
        const text = new TextDecoder();
        for await (const chunk of proc.stdout as ReadableStream<Uint8Array>)
          log = tail(log + text.decode(chunk, { stream: true }));
      }
      return proc.exitCode;
    };

    try {
      const egress = this.egress();
      for (const host of EGRESS_HOSTS) await container.interceptOutboundHttps(host, egress);
      container.start({ enableInternet: false });
      // If this object goes away mid-build, the container doesn't outlive it for long.
      await container.setInactivityTimeout(60_000);

      const ca = await within(
        run(["sh", "-c", `cp ${CA} /usr/local/share/ca-certificates/ && update-ca-certificates`], {
          user: "root",
          cwd: "/",
        }),
      );
      const unpacked = await within(
        run(["tar", "-xf", "-", "-C", "/site", "--no-same-owner"], { stdin: source }),
      );
      if (ca.code !== 0 || unpacked.code !== 0) return await fail("UNAVAILABLE");

      const install = await within(
        step([
          "npm",
          "ci",
          "--cache=/npm-cache",
          "--prefer-offline",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
        ]),
      );
      if (install !== 0) return await fail("BUILD_FAILED");
      if ((await within(step(["npm", "run", "build"]))) !== 0) return await fail("BUILD_FAILED");

      const dir = `/site/${OUTPUT[options.framework]}`;
      const size = await within(
        run([
          "sh",
          "-c",
          `find ${dir} -type f -printf '%s\\n' | awk '{s+=$1} END {print NR, s+0}'`,
        ]),
      );
      const [files = 0, bytes = 0] = size.text.trim().split(" ").map(Number);
      if (size.code !== 0 || !files) return await fail("BUILD_FAILED");
      if (bytes > MAX_OUTPUT_BYTES || files > MAX_OUTPUT_FILES)
        return await fail("OUTPUT_TOO_LARGE");

      const archive = await container.exec(
        ["tar", "-C", dir, "--format=pax", "--mtime=@0", "--no-recursion", "-cf", "-", "-T", "-"],
        {
          user: "node",
          cwd: dir,
          stdin: await this.fileList(container, dir),
          stderr: "ignore",
        },
      );
      const { readable, writable } = new IdentityTransformStream();
      // The runtime stops forwarding a command's output, without an error, once its process object
      // is garbage collected; holding only `stdout` loses the site (P9-1b). Waiting for the exit
      // code keeps the process, and an archive that failed errors the stream.
      const exit = archive.exitCode;
      const send = async () => {
        const stdout = archive.stdout as ReadableStream<Uint8Array>;
        await stdout.pipeTo(writable, { preventClose: true });
        if ((await exit) !== 0) throw new Error("The site could not be archived");
        await writable.close();
      };
      this.ctx.waitUntil(
        Promise.race([send().catch((e) => writable.abort(e)), scheduler.wait(READ_MS)])
          .catch(() => {})
          .then(() => container.destroy())
          .catch(() => {}),
      );
      return { ok: true, site: readable, files, bytes, ms: Date.now() - started, log };
    } catch (e) {
      if (e instanceof Timeout) return await fail("TIMEOUT");
      console.error("Build sandbox failed", e instanceof Error ? e.message : "unknown");
      return await fail("UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  /** Where the container's HTTPS goes. The sandbox test points it at an egress without Google. */
  protected egress(): Fetcher {
    return this.ctx.exports.BuildEgress({ props: {} });
  }

  /** Regular files only: a build can't smuggle links or devices into the archive. */
  private async fileList(container: Container, dir: string): Promise<ReadableStream> {
    const list = await container.exec(["find", ".", "-type", "f"], { user: "node", cwd: dir });
    const { stdout } = await list.output();
    return new Response(stdout).body as ReadableStream;
  }
}

const tail = (s: string) => (s.length > LOG_CHARS ? s.slice(-LOG_CHARS) : s);
