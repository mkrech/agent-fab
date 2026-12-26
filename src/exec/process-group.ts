import { type ChildProcess, execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueMarkers(markers: readonly string[]): string[] {
  return [...new Set(markers.filter((marker) => marker !== ""))];
}

interface ProcessTable {
  /** Every process's parent, from the same look at the process list */
  parents: Map<number, number>;
  /** Pids carrying each wanted sandbox marker in their environment */
  markers: Map<string, Set<number>>;
}

/**
 * Read every process's pid, parent and wanted sandbox marker environment in one look: from /proc
 * on Linux, or from `ps eww -axo pid=,ppid=,command=` on macOS. On macOS `ps` shows no environment
 * for programs in /bin and /usr/bin, so their descendants must be found through `parents`.
 */
function readProcessTable(markers: readonly string[]): ProcessTable {
  const wanted = new Set(uniqueMarkers(markers));
  const parents = new Map<number, number>();
  const markersFound = new Map<string, Set<number>>();
  const add = (marker: string, pid: number) => {
    if (pid === process.pid) return;
    const pids = markersFound.get(marker);
    if (pids) pids.add(pid);
    else markersFound.set(marker, new Set([pid]));
  };
  if (process.platform === "linux") {
    const prefix = `${SANDBOX_PROCESS_MARKER}=`;
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return { parents, markers: markersFound };
    }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        if (close === -1) continue;
        const ppid = Number(stat.slice(close + 1).trim().split(/\s+/)[1]);
        if (Number.isFinite(ppid)) parents.set(pid, ppid);
      } catch {
        continue;
      }
      if (wanted.size === 0 || pid === process.pid) continue;
      try {
        const env = readFileSync(`/proc/${pid}/environ`, "utf8");
        for (const entry of env.split("\0")) {
          if (!entry.startsWith(prefix)) continue;
          const marker = entry.slice(prefix.length);
          if (wanted.has(marker)) add(marker, pid);
        }
      } catch {
        // another user's process, or gone
      }
    }
    return { parents, markers: markersFound };
  }
  let table: string;
  try {
    table = execFileSync("ps", ["eww", "-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return { parents, markers: markersFound };
  }
  const pattern = wanted.size > 0 ? new RegExp(`(?:^|\\s)${escapeRegex(`${SANDBOX_PROCESS_MARKER}=`)}(\\S*)`, "g") : undefined;
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    parents.set(pid, Number(match[2]));
    if (!pattern || pid === process.pid) continue;
    const command = match[3] ?? "";
    pattern.lastIndex = 0;
    let assignment: RegExpExecArray | null;
    while ((assignment = pattern.exec(command)) !== null) {
      const marker = assignment[1] ?? "";
      if (wanted.has(marker)) add(marker, pid);
    }
  }
  return { parents, markers: markersFound };
}

/** All descendants of `roots`, including `roots` themselves and ones in a session of their own */
function descendantsOf(roots: readonly number[], parents: ReadonlyMap<number, number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parents) {
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const seen = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return seen;
}

/**
 * Host processes that carry the sandbox's marker in their environment, also after double-forking
 * with setsid and being reparented away from the process tree. Read from /proc on Linux and from
 * `ps eww` on macOS.
 */
export function markedProcesses(marker: string): number[] {
  if (!marker) return [];
  return [...(readProcessTable([marker]).markers.get(marker) ?? [])];
}

const stoppingMarked = new Map<string, Promise<void>>();

/**
 * End every host process that carries one of the sandbox's markers or is a descendant of `roots`
 * (the live sandbox processes) or of a marked process, SIGTERM first and SIGKILL after the grace
 * period, and resolve only when none remain. All markers and process trees are read together in
 * one look at the process list, and the list is looked at again only while some are left. Needed
 * when the direct sandbox process already exited and left reparented descendants behind, or when
 * a tool hides its environment.
 */
export function stopMarkedProcesses(markers: string | readonly string[], roots: readonly number[] = [], graceMs: number = KILL_GRACE_MS): Promise<void> {
  const list = uniqueMarkers(typeof markers === "string" ? [markers] : markers);
  const rootList = [...new Set(roots.filter((pid) => Number.isInteger(pid) && pid > 0))].sort((a, b) => a - b);
  if (list.length === 0 && rootList.length === 0) return Promise.resolve();
  const key = [...list].sort().join("\n") + (rootList.length > 0 ? `\nroots\n${rootList.join(",")}` : "");
  const existing = stoppingMarked.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const tracked = new Set<number>();
    const scan = () => {
      for (const pid of [...tracked]) if (!processAlive(pid)) tracked.delete(pid);
      const table = readProcessTable(list);
      const marked = new Set<number>();
      for (const pids of table.markers.values()) for (const pid of pids) marked.add(pid);
      const found = descendantsOf([...rootList, ...marked, ...tracked], table.parents);
      for (const pid of found) if (pid !== process.pid && processAlive(pid)) tracked.add(pid);
    };
    const signalAll = (sig: NodeJS.Signals) => {
      for (const pid of [...tracked]) {
        if (!processAlive(pid)) {
          tracked.delete(pid);
          continue;
        }
        try {
          process.kill(pid, sig);
        } catch {
          // already gone
        }
      }
    };
    scan();
    if (tracked.size === 0) return;
    signalAll("SIGTERM");
    const started = Date.now();
    let killed = false;
    let hardDeadline = Number.POSITIVE_INFINITY;
    let lastScan = Date.now();
    for (;;) {
      const now = Date.now();
      if (now - lastScan >= 200) {
        scan();
        lastScan = now;
      } else {
        for (const pid of [...tracked]) if (!processAlive(pid)) tracked.delete(pid);
      }
      if (tracked.size === 0) {
        scan();
        if (tracked.size === 0) break;
      }
      if (!killed && now - started >= graceMs) {
        signalAll("SIGKILL");
        killed = true;
        hardDeadline = now + 5_000;
      } else if (killed) {
        signalAll("SIGKILL");
      }
      if (now >= hardDeadline) {
        signalAll("SIGKILL");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  stoppingMarked.set(key, promise);
  const cleanup = () => {
    if (stoppingMarked.get(key) === promise) stoppingMarked.delete(key);
  };
  void promise.then(cleanup, cleanup);
  return promise;
}

const stopping = new WeakMap<ChildProcess, Map<string, Promise<void>>>();

/**
 * End a child started with detached: true (pi, an ACP agent, a command stage) and its process
 * group, SIGTERM first and SIGKILL after the grace period. Without a marker it only signals the
 * process group and waits until the group is gone (a descendant that leaves the group may
 * survive). With a marker (srt), descendants that left the group or were reparented are found by
 * the marker and the process tree too. Marker-aware and marker-free stops of the same child do
 * not hide one another: a later marker-aware stop still finds descendants the group-only stop missed.
 */
export function stopProcessGroup(child: ChildProcess, marker?: string, graceMs: number = KILL_GRACE_MS): Promise<void> {
  const key = marker ?? "";
  const existing = stopping.get(child)?.get(key);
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
    const tracked = new Set<number>();
    const prune = () => {
      for (const p of [...tracked]) if (!processAlive(p)) tracked.delete(p);
    };
    const scan = () => {
      if (!marker) return;
      prune();
      const table = readProcessTable([marker]);
      const marked = new Set<number>();
      for (const pids of table.markers.values()) for (const p of pids) marked.add(p);
      const found = descendantsOf([pid, ...tracked, ...marked], table.parents);
      for (const p of found) if (p !== pid && p !== process.pid) tracked.add(p);
    };
    const signalPid = (target: number, sig: NodeJS.Signals) => {
      try {
        process.kill(target, sig);
      } catch {
        // already gone
      }
    };
    scan();
    const aliveNow = () => {
      prune();
      if (processGroupAlive(pid) || (child.exitCode === null && child.signalCode === null)) return true;
      for (const p of tracked) if (processAlive(p)) return true;
      return false;
    };
    const signalAll = (sig: NodeJS.Signals) => {
      signal(sig);
      prune();
      for (const p of [...tracked]) signalPid(p, sig);
    };
    if (!aliveNow()) return;
    child.stdin?.end();
    signalAll("SIGTERM");
    const started = Date.now();
    let killed = false;
    let hardDeadline = Number.POSITIVE_INFINITY;
    let lastScan = Date.now();
    for (;;) {
      const now = Date.now();
      if (marker && now - lastScan >= 200) {
        // catch descendants started meanwhile, including ones in their own session
        scan();
        lastScan = now;
      }
      if (!aliveNow()) {
        if (!marker) break;
        // one last look for marked processes (also reparented ones a scan has not seen yet)
        scan();
        if (!aliveNow()) break;
      }
      if (!killed && now - started >= graceMs) {
        signalAll("SIGKILL");
        killed = true;
        hardDeadline = now + 5_000;
      } else if (killed) {
        // newly discovered descendants after the escalation are killed at once too
        signalAll("SIGKILL");
      }
      if (now >= hardDeadline) {
        signalAll("SIGKILL");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  let entries = stopping.get(child);
  if (!entries) {
    entries = new Map();
    stopping.set(child, entries);
  }
  entries.set(key, promise);
  const cleanup = () => {
    const current = stopping.get(child);
    if (!current || current.get(key) !== promise) return;
    current.delete(key);
    if (current.size === 0) stopping.delete(child);
  };
  void promise.then(cleanup, cleanup);
  return promise;
}
