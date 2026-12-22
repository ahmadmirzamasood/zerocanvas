/**
 * Spawns and supervises the embedded `apps/desktop-server` loopback Node process (P11-3).
 *
 * Generates a fresh 256-bit per-launch bearer token, launches the server strictly on `127.0.0.1`
 * with an ephemeral port, waits for the validated JSON ready line, and guarantees clean teardown.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import {
  DESKTOP_BRIDGE_VERSION,
  type DesktopBridgeInfo,
  desktopBridgeInfoSchema,
  desktopServerReadySchema,
} from "@zerocanvas/protocol";

export type LaunchDesktopRuntimeOptions = {
  serverEntryPath: string;
  appOrigin: string;
  /** Defaults to `process.execPath` (Electron runs it as Node via `ELECTRON_RUN_AS_NODE=1`). */
  nodeExecutable?: string;
  /** Startup timeout in milliseconds (default 10s). */
  startupTimeoutMs?: number;
};

export type DesktopRuntimeHandle = {
  info: DesktopBridgeInfo;
  pid: number;
  stop: () => Promise<void>;
};

export function generatePerLaunchToken(): string {
  return randomBytes(32).toString("base64url");
}

function stopChildProcess(child: ChildProcess, graceMs = 8_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    // Windows has no SIGTERM: kill() ends the process at once and leaves its agents running. The
    // server already shuts down when stdin closes.
    if (process.platform !== "win32") child.kill("SIGTERM");
  });
}

export async function launchDesktopRuntime(
  options: LaunchDesktopRuntimeOptions,
): Promise<DesktopRuntimeHandle> {
  const token = generatePerLaunchToken();
  const executable = options.nodeExecutable ?? process.execPath;
  const timeoutMs = options.startupTimeoutMs ?? 10_000;

  const child = spawn(executable, [options.serverEntryPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      ZEROCANVAS_DESKTOP_TOKEN: token,
      ZEROCANVAS_DESKTOP_ALLOWED_ORIGINS: options.appOrigin,
      ZEROCANVAS_DESKTOP_PORT: "0",
    },
  });

  if (!child.pid || !child.stdout || !child.stderr) {
    await stopChildProcess(child);
    throw new Error("Failed to spawn embedded ZeroCanvas desktop runtime.");
  }
  const childStdout = child.stdout;

  const stderrLines: string[] = [];
  const stderrReader = createInterface({ input: child.stderr });
  stderrReader.on("line", (line) => {
    if (stderrLines.length < 20) stderrLines.push(line);
  });

  const ready = await new Promise<DesktopBridgeInfo>((resolve, reject) => {
    let settled = false;
    const stdoutReader = createInterface({ input: childStdout });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdoutReader.close();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        void stopChildProcess(child);
        reject(
          new Error(
            `Embedded desktop runtime timed out after ${timeoutMs} ms.${
              stderrLines.length > 0 ? ` Stderr: ${stderrLines.join(" | ")}` : ""
            }`,
          ),
        );
      });
    }, timeoutMs);
    timer.unref();

    child.once("error", (err) => {
      finish(() => reject(err));
    });

    child.once("exit", (code, signal) => {
      finish(() => {
        reject(
          new Error(
            `Embedded desktop runtime exited before becoming ready (code=${String(code)}, signal=${String(signal)}).${
              stderrLines.length > 0 ? ` Stderr: ${stderrLines.join(" | ")}` : ""
            }`,
          ),
        );
      });
    });

    stdoutReader.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        return;
      }
      const parsedReady = desktopServerReadySchema.safeParse(raw);
      if (!parsedReady.success) return;

      const parsedInfo = desktopBridgeInfoSchema.safeParse({
        version: DESKTOP_BRIDGE_VERSION,
        httpUrl: parsedReady.data.httpUrl,
        wsUrl: parsedReady.data.wsUrl,
        token,
        appOrigin: options.appOrigin,
      });
      if (!parsedInfo.success) {
        finish(() => {
          void stopChildProcess(child);
          reject(new Error(`Invalid runtime ready payload: ${parsedInfo.error.message}`));
        });
        return;
      }
      finish(() => resolve(parsedInfo.data));
    });
  });

  return {
    info: ready,
    pid: child.pid,
    stop: async () => {
      stderrReader.close();
      await stopChildProcess(child);
    },
  };
}
