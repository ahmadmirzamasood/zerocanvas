/**
 * Startup binary discovery and non-interactive auth/health probes (P11-4, `DESKTOP_AGENTS.md §3.1`).
 *
 * Resolves local agent CLIs from custom `binaryPath` overrides or `PATH`, executes bounded
 * non-interactive version/auth probes, and returns sanitized `ProviderDetectionStatus` snapshots.
 * Local tokens and auth files stay strictly inside the local daemon/CLI subprocesses and are
 * never copied to ZeroCanvas Cloud or emitted in logs or status fields.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import {
  type AgentProvider,
  type ProviderDetectionStatus,
  providerDetectionStatusSchema,
} from "@zerocanvas/protocol";

export const PROVIDER_BINARY_NAMES: Readonly<Record<AgentProvider, readonly string[]>> = {
  claudeAgent: ["claude"],
  codex: ["codex"],
  // `cursor` and `antigravity` are the editors' launchers and would open a window.
  cursor: ["cursor-agent"],
  devin: ["devin"],
  antigravity: ["agy"],
  grok: ["grok"],
  droid: ["droid"],
  opencode: ["opencode"],
  pi: ["pi"],
  omp: ["omp"],
};

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const VERSION_PATTERN = /\b\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b/;
const SECRET_LIKE_PATTERN =
  /(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/i;

export type ResolveBinaryOptions = {
  customBinaryPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

export type ResolveBinaryResult = { ok: true; path: string } | { ok: false; error: string };

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(
  candidates: readonly string[],
  options: ResolveBinaryOptions = {},
): ResolveBinaryResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  const custom = options.customBinaryPath?.trim();
  if (custom) {
    if (isExecutableFile(custom, platform)) {
      return { ok: true, path: custom };
    }
    return {
      ok: false,
      error: "Configured binary path was not found or is not executable.",
    };
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  const dirs = rawPath
    .split(platform === "win32" ? ";" : delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir.length > 0);

  const winExts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim())
          .filter((e) => e.length > 0)
      : [""];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      if (platform === "win32" && extname(candidate) === "") {
        for (const ext of winExts) {
          const full = join(dir, `${candidate}${ext}`);
          if (isExecutableFile(full, platform)) return { ok: true, path: full };
        }
        const bare = join(dir, candidate);
        if (isExecutableFile(bare, platform)) return { ok: true, path: bare };
      } else {
        const full = join(dir, candidate);
        if (isExecutableFile(full, platform)) return { ok: true, path: full };
      }
    }
  }

  return {
    ok: false,
    error: `CLI binary (${candidates[0] ?? "agent"}) not found on PATH.`,
  };
}

export type SpawnTarget = {
  command: string;
  args: string[];
};

/**
 * Resolves cross-platform spawn arguments without invoking a shell for normal executables.
 * Windows `.cmd`/`.bat` wrappers are invoked through `cmd.exe /d /s /c` because Node 22+
 * rejects direct spawn of batch files without a shell.
 */
export function buildSpawnTarget(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnTarget {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", binaryPath, ...args],
    };
  }
  return { command: binaryPath, args: [...args] };
}

export type ExecCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export type ExecCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
};

export function spawnCliProcess(
  binaryPath: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: "pipe" | "ignore-stdin" } = {},
): ChildProcess {
  const env = options.env ?? process.env;
  const target = buildSpawnTarget(binaryPath, args, process.platform, env);
  return spawn(target.command, target.args, {
    cwd: options.cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: options.stdio === "pipe" ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
  });
}

export function execCommand(
  binaryPath: string,
  args: readonly string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCliProcess(binaryPath, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: "ignore-stdin",
      });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : "Failed to spawn CLI process.",
      });
      return;
    }

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const finish = (result: ExecCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && typeof child.pid === "number") {
        try {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            shell: false,
          });
          killer.unref();
          setTimeout(() => {
            try {
              killer.kill();
            } catch {
              // Ignore.
            }
          }, 1_000).unref();
        } catch {
          // Fall through to direct kill.
        }
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill race if process already exited.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill race.
        }
      }, 250).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.once("error", (err) => {
      finish({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        spawnError: err.message,
      });
    });

    child.once("close", (code) => {
      finish({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

export function extractVersion(output: string): string | undefined {
  const match = VERSION_PATTERN.exec(output);
  if (!match) return undefined;
  return match[0].slice(0, 64);
}

/** Strips secret-looking values so account labels never carry tokens or keys. */
export function sanitizeAccountLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0 || trimmed.length > 200) return undefined;
  if (SECRET_LIKE_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

/** VS Code-based editors print a version, a commit and an architecture, each on its own line. */
function isEditorVersionOutput(output: string): boolean {
  return /^\d+\.\d+\.\d+[^\r\n]*\r?\n[0-9a-f]{40}\r?\n/.test(output);
}

type AuthProbeOutcome = {
  authenticated: boolean;
  accountLabel?: string;
  error?: string;
};

function parseAuthOutput(result: ExecCommandResult): AuthProbeOutcome {
  if (result.timedOut) {
    return { authenticated: false, error: "Authentication check timed out." };
  }
  if (result.spawnError) {
    return { authenticated: false, error: "Unable to run authentication check." };
  }

  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const trimmedStdout = result.stdout.trim();

  if (trimmedStdout.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedStdout) as Record<string, unknown>;
      const loggedIn =
        parsed.loggedIn === true ||
        parsed.authenticated === true ||
        parsed.status === "authenticated" ||
        parsed.status === "logged_in";
      const accountLabel = sanitizeAccountLabel(
        parsed.accountLabel ?? parsed.email ?? parsed.account ?? parsed.user ?? parsed.username,
      );
      if (loggedIn) {
        return { authenticated: true, accountLabel };
      }
      return {
        authenticated: false,
        accountLabel,
        error: "CLI is installed but not signed in.",
      };
    } catch {
      // Fall through to plain-text heuristics.
    }
  }

  const lower = combined.toLowerCase();
  if (
    /\b(?:not logged in|unauthenticated|not authenticated|login required|sign in required|no active session)\b/.test(
      lower,
    )
  ) {
    return { authenticated: false, error: "CLI is installed but not signed in." };
  }

  if (result.exitCode === 0 && /\b(?:logged in|authenticated|signed in)\b/.test(lower)) {
    const emailMatch = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(combined);
    return {
      authenticated: true,
      accountLabel: sanitizeAccountLabel(emailMatch?.[0]),
    };
  }

  if (result.exitCode !== 0) {
    return { authenticated: false, error: "CLI is installed but not signed in." };
  }

  return { authenticated: false, error: "Unable to determine CLI sign-in status." };
}

const SIGN_IN_CHECKED: ReadonlySet<AgentProvider> = new Set(["claudeAgent", "codex"]);

export type ProbeProviderOptions = {
  customBinaryPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** Reports `unsupported` for ACP agents: only their adapter, which speaks ACP, can check sign-in. */
export async function probeProvider(
  provider: AgentProvider,
  options: ProbeProviderOptions = {},
): Promise<ProviderDetectionStatus> {
  const resolved = resolveBinary(PROVIDER_BINARY_NAMES[provider], {
    customBinaryPath: options.customBinaryPath,
    env: options.env,
  });

  if (!resolved.ok) {
    return providerDetectionStatusSchema.parse({
      provider,
      installed: false,
      authenticated: false,
      error: resolved.error,
    });
  }

  const binaryPath = resolved.path;
  const versionResult = await execCommand(binaryPath, ["--version"], {
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  if (isEditorVersionOutput(versionResult.stdout)) {
    return providerDetectionStatusSchema.parse({
      provider,
      installed: false,
      authenticated: false,
      error: "Found the code editor, not its command-line agent.",
    });
  }
  const version = extractVersion(`${versionResult.stdout}\n${versionResult.stderr}`);

  let authOutcome: AuthProbeOutcome;
  if (provider === "claudeAgent") {
    const authResult = await execCommand(binaryPath, ["auth", "status"], {
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
    authOutcome = parseAuthOutput(authResult);
  } else if (provider === "codex") {
    const authResult = await execCommand(binaryPath, ["login", "status"], {
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
    authOutcome = parseAuthOutput(authResult);
  } else {
    authOutcome = {
      authenticated: false,
      error: "This agent is not supported yet.",
    };
  }

  return providerDetectionStatusSchema.parse({
    provider,
    installed: true,
    authenticated: authOutcome.authenticated,
    ...(version ? { version } : {}),
    binaryPath,
    ...(authOutcome.accountLabel ? { accountLabel: authOutcome.accountLabel } : {}),
    ...(authOutcome.error ? { error: authOutcome.error } : {}),
    ...(authOutcome.authenticated
      ? {}
      : { problem: SIGN_IN_CHECKED.has(provider) ? "signed-out" : "unsupported" }),
  });
}
