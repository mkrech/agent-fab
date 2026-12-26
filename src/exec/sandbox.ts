// The small interface through which every process of a run starts, and the `none` provider:
// the same behaviour as before, with the daemon's permissions and environment.
//
// A provider opens one sandbox per run and removes it for good when the run is merged or
// discarded. The engine and the workflows never see a provider or a sandbox: the executors of a
// run hand its sandbox to the agent backends and the shell.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FAB_MARKER, cleanEnv } from "../env.ts";
import { ensureRealDir, removeNoFollow } from "./private-fs.ts";
import { stopProcessGroup } from "./process-group.ts";
import { SANDBOX_BASE_ENV, type SandboxEnvironmentOptions, missingSandboxEnv, sandboxEnvironment, sandboxGitConfig, sandboxTempBase } from "./sandbox-env.ts";
import { srtProvider } from "./srt.ts";
export { SANDBOX_BASE_ENV, type SandboxEnvironmentOptions, missingSandboxEnv, sandboxEnvironment, sandboxGitConfig, sandboxTempBase };

/** Where git of a sandboxed run may write in the main repo's .git (the rest stays read-only) */
export interface SandboxGitPaths {
  /** The main repo's common git directory (readable in the sandbox) */
  dir: string;
  /** The main checkout root; differs from repo when agent-fab runs from a linked worktree */
  mainWorktree?: string;
  /** Paths the run may write to: objects, refs/heads/run, logs/refs/heads/run and its worktree's git dir */
  write: readonly string[];
  /** Paths inside those writable paths that stay read-only (the worktree's .git file, gitdir, commondir, config.worktree) */
  readOnly: readonly string[];
}

/** Network rules of one process: hosts and local ports it may reach, and whether it may bind locally. */
export interface SandboxNetworkRules {
  /** Hosts or `host:port` entries the process may reach (e.g. a model server in the local network) */
  hosts?: readonly string[];
  /** Loopback ports the process may connect to (e.g. a model server on 127.0.0.1) */
  localPorts?: readonly number[];
  /** Allows binding on loopback; on macOS opencode needs it, which also reaches every server on this machine */
  allowLocalBinding?: boolean;
}

export interface SandboxRun {
  id: string;
  worktree: string;
  /** The repo root: private directories of a sandboxed run live under its .board/sandboxes */
  repo?: string;
  /** The run's private home; set for sandboxed runs, absent for none */
  home?: string;
  /** The run's private temporary directory; short enough for Unix sockets, absent for none */
  tmpdir?: string;
  /** Names from .board/config.json sandboxEnv: host variables passed into the sandbox */
  sandboxEnv?: readonly string[];
  /** Host paths from sandboxRead plus what the agent backends need readable in the sandbox */
  sandboxRead?: readonly string[];
  /** Hosts from .board/config.json sandboxHosts every process of the run may reach (`*`: every host) */
  sandboxHosts?: readonly string[];
  /** Commands the run's agent backends start, so a provider can make them readable when in the home */
  sandboxTools?: readonly string[];
  /** Network rules by agent backend id: only that backend's processes get them, never command stages or git */
  agentNetworks?: Readonly<Record<string, SandboxNetworkRules>>;
  /** The paths of the main repo's .git a sandboxed run may write to, and those that stay read-only */
  git?: SandboxGitPaths;
  /** Grace period between SIGTERM and SIGKILL for this run's processes, in ms (tests); default KILL_GRACE_MS */
  killGraceMs?: number;
}

export interface PrivateRunDirs {
  /** The run's private home, under <repo>/.board/sandboxes/<id>/home */
  home: string;
  /** The run's private temporary directory, short enough for a Unix socket (103 bytes on macOS) */
  tmpdir: string;
}

/** The private directories of a run, by repo and run id; the same after a restart */
export function privateRunDirs(repo: string, id: string): PrivateRunDirs {
  const root = resolve(repo);
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return {
    home: join(root, ".board", "sandboxes", id, "home"),
    tmpdir: join(sandboxTempBase(), `af-${hash}-${id}`),
  };
}

function ownerUid(path: string): number | undefined {
  const uid = statSync(path).uid;
  return typeof uid === "number" ? uid : undefined;
}

function ownUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function assertOwnedNotLink(path: string, what: string): void {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      mkdirSync(path, { mode: 0o700 });
      st = lstatSync(path);
    } else {
      throw err;
    }
  }
  if (st.isSymbolicLink()) throw new Error(`refusing ${what} ${path}: it is a link, not a real directory`);
  if (!st.isDirectory()) throw new Error(`refusing ${what} ${path}: it is not a real directory`);
  const uid = ownerUid(path);
  const mine = ownUid();
  if (uid !== undefined && mine !== undefined && uid !== mine) throw new Error(`refusing ${what} ${path}: it belongs to another user`);
}

/** Create the private home (with its XDG folders and sessions) and temporary directory of a run; idempotent */
export function ensurePrivateRunDirs(repo: string, id: string): PrivateRunDirs {
  const dirs = privateRunDirs(repo, id);
  const root = resolve(repo);
  const runRoot = join(root, ".board", "sandboxes", id);
  mkdirSync(dirname(runRoot), { recursive: true, mode: 0o700 });
  assertOwnedNotLink(runRoot, "private sandbox directory");
  assertOwnedNotLink(dirs.home, "private home");
  for (const parts of [[".config"], [".cache"], [".local"], [".local", "share"], [".local", "state"], ["sessions"]] as string[][]) {
    ensureRealDir(dirs.home, ...parts);
  }
  mkdirSync(dirname(dirs.tmpdir), { recursive: true, mode: 0o700 });
  assertOwnedNotLink(dirs.tmpdir, "temporary directory");
  return dirs;
}

/** Remove the private home and temporary directory of a run (merged, discarded, or in tests) */
export function removePrivateRunDirs(repo: string, id: string): void {
  const dirs = privateRunDirs(repo, id);
  const errors: string[] = [];
  for (const path of [join(resolve(repo), ".board", "sandboxes", id), dirs.tmpdir]) {
    try {
      removeNoFollow(path);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("; "));
}

export interface SandboxSpawnOptions {
  /** Additional environment variables; the provider decides what of the host's environment is passed on */
  env?: Record<string, string>;
  /**
   * Standard input: a pipe that stays open for a conversation with an agent (default), or none:
   * the process gets /dev/null, as command stages had before sandboxes
   */
  stdin?: "pipe" | "none";
  /** Agent backend id of this process: it gets that agent's network rules; command stages and git have none */
  agent?: string;
  /** Called when the sandbox refuses a connection to a host and port (srt's debug output) */
  onRefusedHost?: (host: string, port: number) => void;
}

export interface SandboxExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be started */
  error?: Error;
}

export interface SandboxProcess {
  /** Standard input: stays open for a conversation with an agent; null when spawn asked for none */
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  /** Resolves when the process was started, or when starting failed (error set); optional for simple providers */
  readonly started?: Promise<{ error?: Error }>;
  /** Resolves when the process itself ended, without waiting for descendants that keep its streams open */
  readonly exited?: Promise<SandboxExit>;
  /** Resolves when the process ended and its streams are closed (also when it could not start) */
  readonly exit: Promise<SandboxExit>;
  /** Ends the process and everything it started: SIGTERM, SIGKILL after KILL_GRACE_MS */
  stop(): Promise<void>;
  readonly pid?: number;
}

export interface Sandbox {
  /** The run's working directory as its processes see it */
  readonly cwd: string;
  /** The run's private home when sandboxed; undefined for none */
  readonly home?: string;
  /** The run's private temporary directory when sandboxed; undefined for none */
  readonly tmpdir?: string;
  /** Starts one process in the sandbox */
  spawn(command: string, args: string[], options?: SandboxSpawnOptions): SandboxProcess;
  /** Ends every process started through this sandbox (cancel, shutdown); optional for simple providers */
  stopAll?(): Promise<void>;
}

export interface SandboxProvider {
  /** Name of the provider, e.g. "none" or "srt" */
  readonly id: string;
  /** Why it cannot be used here; undefined: it can */
  unavailable(): Promise<string | undefined>;
  /**
   * Why this provider cannot enforce the hosts named in .board/config.json sandboxHosts
   * (`host`, `host:port`, `*.example.com` or `*`); undefined when it can. A provider that
   * does not implement this cannot enforce them, except `none`, where the setting has no effect.
   */
  hostsBlocker?(hosts: readonly string[]): string | undefined;
  /** Opens the run's sandbox, or finds the existing one again after a restart */
  open(run: SandboxRun): Promise<Sandbox>;
  /** Removes it for good */
  remove(run: { id: string }): Promise<void>;
}

function wrapChild(child: ChildProcess, graceMs?: number): SandboxProcess {
  let spawnError: Error | undefined;
  let settledStart = false;
  let resolveStarted: (result: { error?: Error }) => void = () => {};
  const started = new Promise<{ error?: Error }>((resolve) => {
    resolveStarted = (result) => {
      if (settledStart) return;
      settledStart = true;
      resolve(result);
    };
  });
  child.once("spawn", () => resolveStarted({}));
  let settledExit = false;
  let resolveExited: (result: SandboxExit) => void = () => {};
  const exited = new Promise<SandboxExit>((resolve) => {
    resolveExited = (result) => {
      if (settledExit) return;
      settledExit = true;
      resolve(result);
    };
  });
  child.once("error", (error) => {
    spawnError = error;
    resolveStarted({ error });
    resolveExited({ code: null, signal: null, error });
  });
  child.once("exit", (code, signal) => resolveExited({ code, signal }));
  const exit = new Promise<SandboxExit>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal, ...(spawnError ? { error: spawnError } : {}) }));
  });
  return {
    stdin: child.stdin ?? null,
    stdout: child.stdout!,
    stderr: child.stderr!,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    started,
    exited,
    exit,
    stop: () => stopProcessGroup(child, undefined, graceMs),
  };
}

export function createNoneSandboxProvider(): SandboxProvider {
  return {
    id: "none",
    async unavailable() {
      return undefined;
    },
    async open(run) {
      // none itself gets no private directories and keeps the daemon's environment; a provider
      // that uses this one as a base and passes the private directories gets them as a sandbox
      const dirs = run.home !== undefined && run.tmpdir !== undefined ? { home: run.home, tmpdir: run.tmpdir } : undefined;
      return {
        cwd: run.worktree,
        ...(dirs ?? {}),
        spawn(command, args, options = {}) {
          const env = dirs
            ? { ...sandboxEnvironment({ home: dirs.home, tmpdir: dirs.tmpdir, names: run.sandboxEnv ?? [], env: options.env, host: process.env }), ...FAB_MARKER }
            : cleanEnv({ ...process.env, ...options.env, ...FAB_MARKER });
          const child = spawn(command, args, {
            cwd: run.worktree,
            env,
            stdio: [options.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
            // own process group, so stop() signals the whole group
            detached: true,
          });
          return wrapChild(child, run.killGraceMs);
        },
      };
    },
    async remove() {},
  };
}

/** The default provider: today's behaviour, outside any sandbox */
export const noneProvider = createNoneSandboxProvider();

/** The providers agent-fab knows; a new provider adds one module and one entry here */
export const sandboxProviders: readonly SandboxProvider[] = [noneProvider, srtProvider];

/** Names of the sandbox providers in configuration */
export function sandboxProviderIds(providers: readonly SandboxProvider[] = sandboxProviders): string[] {
  return providers.map((provider) => provider.id);
}

/** The provider of that name, or undefined */
export function findSandboxProvider(id: string, providers: readonly SandboxProvider[] = sandboxProviders): SandboxProvider | undefined {
  return providers.find((provider) => provider.id === id);
}

/** The message when a run cannot start because its sandbox provider is not available; says why and what to do */
export function sandboxUnavailableMessage(id: string, why: string, available: readonly string[]): string {
  const known = available.length > 0 ? available.join(", ") : "none";
  return `The sandbox provider "${id}" is not available: ${why}. Fix that or set "sandbox" to another provider in .board/config.json (available: ${known}), then restart the daemon: agent-fab stop, once no run is active, then agent-fab. agent-fab does not fall back to "none".`;
}
