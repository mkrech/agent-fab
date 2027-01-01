// The small interface through which every process of a run starts, and the `none` provider:
// the same behaviour as before, with the daemon's permissions and environment.
//
// A provider opens a run's sandbox whenever something has to work in it and closes it when nothing
// does. With `none` a run works in a worktree on the host; every other provider keeps the run's files
// itself, in a box (BoxProvider). It removes the box when the run is merged or discarded. The
// engine and the workflows never see a provider or a sandbox: the executors of a run hand its
// sandbox to the agent backends and the shell.

import { spawn } from "node:child_process";
import { FAB_MARKER, cleanEnv } from "../env.ts";
import { openshellProvider } from "./openshell-provider.ts";
import { wrapChild } from "./wrap-child.ts";
export { missingSandboxEnv, sandboxEnvironment } from "./sandbox-env.ts";

/** Network rules of one process: hosts and local ports it may reach. */
export interface SandboxNetworkRules {
  /** Hosts or `host:port` entries the process may reach (e.g. a model server in the local network) */
  hosts?: readonly string[];
  /** Loopback ports the process may connect to (e.g. a model server on 127.0.0.1) */
  localPorts?: readonly number[];
}

/** What a provider gets that works in the run's worktree on the host (`none`) */
export interface WorktreeRun {
  id: string;
  worktree: string;
  /** Grace period between SIGTERM and SIGKILL for this run's processes, in ms (tests); default KILL_GRACE_MS */
  killGraceMs?: number;
}

/**
 * What a provider gets that keeps the run's files itself, in a box. No folder of the host belongs to
 * the run: its commits go in and out as bundles (box-git.ts).
 */
export interface SandboxRun {
  id: string;
  /** The repo on the host */
  repo: string;
  /** The run's branch there, run/<id> */
  branch: string;
  /** The branch the run started from and merges into */
  base: string;
  /**
   * Writes the settings of the run's agents into a folder of the host, for the provider to send into the box
   * before an agent works there. Not needed for a box opened only for git.
   */
  prepareHome(folder: string): void | Promise<void>;
  /** Names from .board/config.json sandboxEnv: host variables passed into the sandbox */
  sandboxEnv?: readonly string[];
  /** Opened only for git (a commit before a diff or merge, aborting an update): no agent works in it */
  gitOnly?: boolean;
  /** Hosts from .board/config.json sandboxHosts every process of the run may reach (`*`: every host) */
  sandboxHosts?: readonly string[];
  /** Network rules by agent backend id: only that backend's processes get them, never command stages or git */
  agentNetworks?: Readonly<Record<string, SandboxNetworkRules>>;
  /** Agent backend ids this run uses; a box missing one of them cannot be used */
  agents?: readonly string[];
  /** From .board/config.json sandboxMemory and sandboxCpus, or their defaults */
  limits: SandboxLimits;
  /** Grace period between SIGTERM and SIGKILL for this run's processes, in ms (tests); default KILL_GRACE_MS */
  killGraceMs?: number;
  /**
   * Called once when the box, or what it needs, is gone while something works in it: before the
   * processes that ended with it report their exit, which says nothing about their work
   */
  onLost?: (why: string) => void;
  /** Where the provider says in the run's log what it is doing, e.g. preparing its sandbox */
  log?: (message: string) => void;
  /** Aborted when the run's opening is cancelled or closed, so the provider stops waiting or preparing */
  signal?: AbortSignal;
}

/** What one run may take of the machine its box is on */
export interface SandboxLimits {
  /** In bytes */
  memory: number;
  cpus: number;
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
  /** Called when the sandbox refuses a connection to a host and port */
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
  /** The run's home in its box, as its processes see it; undefined for none */
  readonly home?: string;
  /** Starts one process in the sandbox */
  spawn(command: string, args: string[], options?: SandboxSpawnOptions): SandboxProcess;
  /**
   * Closes the sandbox and ends every process started through it: when the run ended and nothing
   * else works in it, on cancel and on shutdown. Optional for simple providers.
   */
  stopAll?(): Promise<void>;
}

interface ProviderBase {
  /** Name of the provider, e.g. "none" */
  readonly id: string;
  /**
   * Why it cannot be used here; undefined: it can. With `start` a run is about to start: only then
   * may it take a while, and start what is stopped
   */
  unavailable(options?: { start?: boolean }): Promise<string | undefined>;
  /** Why there is no room now for a run with these limits; `id`: the run, which may have a box already */
  roomBlocker?(limits: SandboxLimits, id?: string): Promise<string | undefined>;
  /**
   * Why this provider cannot enforce the hosts named in .board/config.json sandboxHosts
   * (`host`, `host:port`, `*.example.com` or `*`); undefined when it can. A provider that
   * does not implement this cannot enforce them, except `none`, where the setting has no effect.
   */
  hostsBlocker?(hosts: readonly string[]): string | undefined;
  /**
   * True when the provider has one network for the whole run, so the agents' model hosts are open
   * for command stages and git too. The manager names those hosts in the run's log once.
   */
  readonly singleNetworkForAllProcesses?: boolean;
  /**
   * Why a run whose workflow uses these agent backends cannot start under this provider
   * (undefined when it can), e.g. an agent the sandbox does not have.
   */
  agentBlocker?(agents: readonly string[]): Promise<string | undefined>;
  /** Removes it for good; also when there is none (any more) */
  remove(run: { id: string }): Promise<void>;
}

/** A provider whose runs have a worktree on the host: `none` */
export interface WorktreeProvider extends ProviderBase {
  readonly keepsFiles?: false;
  /** Opens the run's sandbox: again after it was closed, or after a restart */
  open(run: WorktreeRun): Promise<Sandbox>;
}

/** A provider that keeps the files of a run itself, in a box; the host has only the run's branch */
export interface BoxProvider extends ProviderBase {
  readonly keepsFiles: true;
  /**
   * Opens the run's box, and makes it the first time: again after it was closed, or after a restart.
   * Then the branch and its base have to be in it (bringIn in box-git.ts). A run has at most one
   * open at a time.
   */
  open(run: SandboxRun): Promise<Sandbox>;
  /** Is the run's box still there, open or closed? Rejects when that cannot be told */
  exists(run: { id: string }): Promise<boolean>;
  /** Ends what a daemon that died, or a box that was lost, left working for this run, inside and on the host. The files stay */
  stopLeft?(run: { id: string }): Promise<void>;
  /**
   * Removes the boxes and keys of `repo` whose run is gone. What belongs to another repo stays, and
   * so does what does not say whose it is, which is named in the log. It starts nothing: false when
   * nothing could be asked.
   */
  removeLeft?(options: { repo: string; isKnown: (id: string) => boolean; log: (message: string) => void }): Promise<boolean>;
}

export type SandboxProvider = WorktreeProvider | BoxProvider;

/** The default provider: today's behaviour, outside any sandbox */
export const noneProvider: WorktreeProvider = {
  id: "none",
  async unavailable() {
    return undefined;
  },
  async open(run) {
    return {
      cwd: run.worktree,
      spawn(command, args, options = {}) {
        const child = spawn(command, args, {
          cwd: run.worktree,
          env: cleanEnv({ ...process.env, ...options.env, ...FAB_MARKER }),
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

/** The providers agent-fab knows; a new provider adds one module and one entry here */
export const sandboxProviders: readonly SandboxProvider[] = [noneProvider, openshellProvider];

/** Provider names that were removed; old settings and run files can still name them */
export const REMOVED_SANDBOX_PROVIDERS: readonly string[] = ["srt", "gondolin"];

/** The message when .board/config.json names a sandbox provider that was removed */
export function removedSandboxMessage(id: string): string {
  return `The sandbox provider "${id}" was removed. Set "sandbox" to "none" in .board/config.json, then restart the daemon: agent-fab stop, once no run is active, then agent-fab.`;
}

/** The message when an open run from a removed sandbox provider is acted on */
export function removedRunSandboxMessage(id: string, runId: string, worktree: string): string {
  return `The sandbox provider "${id}" this run began with was removed. The run's worktree ${worktree} may hold uncommitted changes that are not on its branch: commit what is left in ${worktree} first, then merge its branch run/${runId} by hand, then discard the run with d. It never goes on without a sandbox.`;
}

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
