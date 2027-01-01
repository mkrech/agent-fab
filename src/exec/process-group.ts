import type { ChildProcess } from "node:child_process";

// Signals to a whole process group. Shell commands and pi are started with `detached: true`, so
// each gets its own group; stopping the group also reaches what they started (npm test, a dev
// server from pi's bash tool, a nested sh). Killing only the leader would leave those running.

/** Grace period between SIGTERM and SIGKILL when a process group is stopped */
export const KILL_GRACE_MS = 5_000;

/** Environment variable carrying a sandbox's unique process marker; descendants inherit it */
export const SANDBOX_PROCESS_MARKER = "AGENT_FAB_SANDBOX_PROCESS";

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

/** Is the process or any process in its group still alive? */
export function processGroupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const stopping = new WeakMap<ChildProcess, Promise<void>>();

/**
 * End a child started with detached: true (pi, an ACP agent, a command stage) and everything in
 * its process group, SIGTERM first and SIGKILL after the grace period. Resolves only when the
 * whole process group is gone — including descendants that ignore SIGTERM and outlive the leader.
 */
export function stopProcessGroup(child: ChildProcess, graceMs: number = KILL_GRACE_MS): Promise<void> {
  const existing = stopping.get(child);
  if (existing) return existing;
  const pid = child.pid;
  const promise = (async () => {
    if (pid === undefined) return;
    const signal = (sig: NodeJS.Signals) => {
      if (!signalProcessGroup(pid, sig) && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    const alive = () => processGroupAlive(pid) || (child.exitCode === null && child.signalCode === null);
    if (!alive()) return;
    child.stdin?.end();
    signal("SIGTERM");
    const started = Date.now();
    let killed = false;
    let hardDeadline = Number.POSITIVE_INFINITY;
    for (;;) {
      const now = Date.now();
      if (!alive()) break;
      if (!killed && now - started >= graceMs) {
        signal("SIGKILL");
        killed = true;
        hardDeadline = now + 5_000;
      } else if (killed) {
        signal("SIGKILL");
      }
      if (now >= hardDeadline) {
        signal("SIGKILL");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  stopping.set(child, promise);
  const cleanup = () => {
    if (stopping.get(child) === promise) stopping.delete(child);
  };
  void promise.then(cleanup, cleanup);
  return promise;
}
