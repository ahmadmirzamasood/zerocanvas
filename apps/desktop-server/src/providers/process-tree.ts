/**
 * Owned process-tree termination shared by CLI turns, ACP sessions and stdio connectors.
 */
import { type ChildProcess, spawn } from "node:child_process";

// taskkill takes about 0.4 s on an idle machine and over 1 s on a busy one. Giving up early kills the
// wrapper first, which orphans the agent this is meant to stop.
const TASKKILL_GUARD_MS = 5_000;
const SETTLE_TIMEOUT_MS = 6_000;

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Stops `child` and its descendants, resolving once it has exited (or after a bounded wait).
 *
 * Windows: `taskkill /T` walks the tree from the parent, so the parent must stay alive until it
 * finishes; killing a `.cmd` wrapper first orphans the agent behind it. The direct kill is the
 * fallback for environments where taskkill hangs. POSIX: signals the process group when the child
 * was spawned with `detached: true`.
 */
export function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (typeof pid !== "number" || hasExited(child)) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const settle = setTimeout(resolve, SETTLE_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(settle);
      resolve();
    });

    const signal = (name: NodeJS.Signals) => {
      if (hasExited(child)) return;
      if (process.platform !== "win32") {
        try {
          process.kill(-pid, name);
        } catch {
          // Not a process-group leader, or the group already exited.
        }
      }
      child.kill(name);
    };

    if (process.platform !== "win32") {
      signal("SIGTERM");
      setTimeout(() => signal("SIGKILL"), 300).unref();
      return;
    }

    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    });
    const guard = setTimeout(() => {
      killer.kill();
      signal("SIGKILL");
    }, TASKKILL_GUARD_MS);
    const done = () => {
      clearTimeout(guard);
      signal("SIGKILL");
    };
    killer.once("error", done);
    killer.once("exit", done);
  });
}
