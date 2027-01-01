// The daemon of a repo (agent-fab serve): owns its RunManager, the runners and their pi processes,
// and serves them on the repo's control socket, to the TUI (RemoteBoard) and the pi extension.
// Quitting a TUI only disconnects it; the runs keep going until the daemon stops (agent-fab stop,
// Q on the board, SIGTERM, or idle: no active run, no TUI and no shell in a box for idleMs).

import { type ChildProcess, spawn } from "node:child_process";
import { AutoPilot } from "./board/auto.ts";
import { fabEnv } from "./env.ts";
import { Backlog } from "./board/backlog.ts";
import { cleanupLogs } from "./board/log-file.ts";
import { RunManager } from "./board/manager.ts";
import type { SandboxProvider } from "./exec/sandbox.ts";
import { type ControlServer, startControlServer } from "./control/server.ts";
import type { LockInfo } from "./board/lock.ts";
import type { VersionInfo } from "./version.ts";

export const DEFAULT_IDLE_MS = 10 * 60_000;
const IDLE_CHECK_MS = 30_000;

export interface DaemonOptions {
  repo: string;
  piCommand?: string;
  /** Default agent (--agent) */
  agent?: string;
  worktreeDir?: string;
  /** Sandbox provider name for new runs; default from the main checkout's .board/config.json, else none */
  sandbox?: string;
  /** Sandbox provider for new runs (tests/custom); overrides sandbox and the config */
  sandboxProvider?: SandboxProvider;
  /** Sandbox providers the daemon knows, e.g. for resumed runs (tests/custom) */
  sandboxProviders?: readonly SandboxProvider[];
  /** Stop after this long without an active run and without a connected TUI; 0 = never */
  idleMs?: number;
  /** Socket path (tests); default: the repo's socket in ~/.agent-fab/boards */
  socket?: string;
  /** A RunManager to serve (tests); default: one for repo with the real executors */
  manager?: RunManager;
  /** Version reported in hello (tests); default the package's own */
  version?: VersionInfo;
  log?: (message: string) => void;
}

export interface Daemon {
  readonly manager: RunManager;
  /** The ticket autopilot's passes */
  readonly auto: AutoPilot;
  readonly control: ControlServer;
  /** Took over the lock of a crashed process with this PID */
  readonly tookOver: LockInfo | undefined;
  /** Interrupt and save the active runs, release the lock, close the socket */
  stop(reason: string): Promise<void>;
  /** Resolves once the daemon has stopped */
  readonly stopped: Promise<void>;
}

const isActive = (status: string) => status === "running" || status === "waiting";

export interface KeepAwakeOptions {
  platform?: NodeJS.Platform;
  /** AGENT_FAB_CAFFEINATE; "0" turns it off */
  setting?: string;
  spawn?: (command: string, args: string[]) => ChildProcess;
  log?: (message: string) => void;
}

/**
 * On macOS, keep the machine from sleeping while an autopilot pass runs: caffeinate -i (idle
 * sleep only; closing the lid still sleeps), tied to the daemon's PID so it never outlives it.
 * Returns how to stop watching.
 */
export function keepAwake(auto: AutoPilot, options: KeepAwakeOptions = {}): () => void {
  if ((options.platform ?? process.platform) !== "darwin" || (options.setting ?? fabEnv("CAFFEINATE")) === "0") return () => {};
  const start = options.spawn ?? ((command, args) => spawn(command, args, { stdio: "ignore" }));
  let child: ChildProcess | undefined;
  let unavailable = false;
  const update = () => {
    if (auto.active && !child && !unavailable) {
      const started = start("caffeinate", ["-i", "-w", String(process.pid)]);
      child = started;
      started.on("error", (err) => {
        options.log?.(`caffeinate: ${err.message}; the Mac may sleep during the autopilot`);
        unavailable = true;
        if (child === started) child = undefined;
      });
      started.on("exit", () => {
        if (child === started) child = undefined;
      });
      options.log?.("keeping the Mac awake while the autopilot runs (caffeinate -i; AGENT_FAB_CAFFEINATE=0 turns it off)");
    } else if (!auto.active && child) {
      child.kill();
      child = undefined;
    }
  };
  const unsubscribe = auto.subscribe(update);
  return () => {
    unsubscribe();
    child?.kill();
    child = undefined;
  };
}

/** Start the daemon for a repo; throws LockError when another agent-fab holds the repo */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const log = options.log ?? ((m: string) => console.error(`${new Date().toISOString()} ${m}`));
  const manager =
    options.manager ??
    new RunManager({
      repo: options.repo,
      log,
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      ...(options.agent ? { defaultAgent: options.agent } : {}),
      ...(options.worktreeDir ? { worktreeDir: options.worktreeDir } : {}),
      ...(options.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
      ...(options.sandboxProvider ? { sandboxProvider: options.sandboxProvider } : {}),
      ...(options.sandboxProviders ? { sandboxProviders: options.sandboxProviders } : {}),
    });
  manager.setLog(log);
  const tookOver = manager.lock();
  const auto = new AutoPilot(manager, { log: (m) => log(`auto ${m}`) });
  const awake = keepAwake(auto, { log });
  let stopping: Promise<void> | undefined;
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
  let control: ControlServer | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const stop = (reason: string): Promise<void> => {
    stopping ??= (async () => {
      log(`stopping: ${reason}`);
      if (idleTimer) clearInterval(idleTimer);
      // before the runs are cancelled: the pass is interrupted, not halted by their end
      auto.shutdown();
      awake();
      await manager.shutdown().catch((err: Error) => log(`shutdown: ${err.message}`));
      await control?.close().catch(() => {});
      log("stopped");
      resolveStopped();
    })();
    return stopping;
  };

  try {
    manager.loadPersisted();
    cleanupLogs(manager.boardDir);
    auto.load();
    manager.subscribe(() => auto.poke());
    const backlog = new Backlog(manager.repo);
    control = await startControlServer(manager, {
      backlog,
      auto,
      ...(options.socket ? { path: options.socket } : {}),
      ...(options.version ? { version: options.version } : {}),
      daemon: { onShutdown: () => void stop("agent-fab stop") },
    });
  } catch (err) {
    manager.unlock();
    throw err;
  }
  log(`serving ${manager.repo} on ${control.path} (PID ${process.pid})`);
  // as the board did when it started: boxes, base status of finished runs, models of all workflows
  void manager.checkBoxes();
  void manager.refreshBaseStatus();
  void manager.checkAllModels();

  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  if (idleMs > 0) {
    let idleSince = Date.now();
    idleTimer = setInterval(
      () => {
        const busy = control!.boardClients > 0 || manager.shellOpen || auto.active !== undefined || manager.list().some((s) => isActive(s.status));
        if (busy) idleSince = Date.now();
        else if (Date.now() - idleSince >= idleMs) void stop(`idle for ${Math.round(idleMs / 60_000)} min`);
      },
      Math.min(IDLE_CHECK_MS, idleMs),
    );
    idleTimer.unref();
  }

  return { manager, auto, control, tookOver, stop, stopped };
}
