import type { ChildProcess } from "node:child_process";

// Signals to a whole process group. Shell commands and pi are started with `detached: true`, so
// each gets its own group; stopping the group also reaches what they started (npm test, a dev
// server from pi's bash tool, a nested sh). Killing only the leader would leave those running.

/** Grace period between SIGTERM and SIGKILL when a process group is stopped */
export const KILL_GRACE_MS = 5_000;

/**
 * Send a signal to the process group led by pid; false if neither the group nor the process exists.
 * Right after spawn the child may not have called setsid yet, so its group does not exist: then
 * the signal goes to the process itself, which would otherwise miss a cancel sent at once.
 */
export function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal); // group not formed yet (or already gone)
      return true;
    } catch {
      return false; // process already gone
    }
  }
}

/**
 * End a child started with detached: true (pi, an ACP agent) and everything in its process group
 * (processes its tools started): stdin closed and SIGTERM, SIGKILL after the grace period.
 */
export async function stopProcessGroup(child: ChildProcess): Promise<void> {
  const signal = (sig: NodeJS.Signals) => {
    if (!signalProcessGroup(child.pid, sig) && child.exitCode === null && child.signalCode === null) child.kill(sig);
  };
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal("SIGKILL");
        resolve();
      }, KILL_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin?.end();
      signal("SIGTERM");
    });
  } else {
    // the agent is gone already, but processes its tools started may still run in its group
    signalProcessGroup(child.pid, "SIGTERM");
  }
  // whatever ignores SIGTERM is killed after the grace period (unref: does not delay quitting)
  const killTimer = setTimeout(() => signalProcessGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
  killTimer.unref();
}
