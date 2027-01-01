// The environment helpers shared by the sandbox providers, kept separate from sandbox.ts so
// providers can import them without a module cycle.

import { join } from "node:path";
import { cleanEnv } from "../env.ts";
import type { SandboxLimits } from "./sandbox.ts";

/**
 * Git settings every process of a sandboxed run gets: no automatic clean-up (gc and maintenance),
 * so a commit in a sandbox that may not write packed-refs.lock prints no error about it.
 */
export function sandboxGitConfig(): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
  };
}

/** Host variables every sandbox passes on, if they are set */
export const SANDBOX_BASE_ENV = ["PATH", "LANG", "TERM", "TZ", "USER", "SHELL"] as const;

export interface SandboxEnvironmentOptions {
  /** The run's home in its box */
  home: string;
  /** Its temporary directory there */
  tmpdir: string;
  /** Names from sandboxEnv whose host values are passed on */
  names?: readonly string[];
  /** Variables agent-fab adds for this process (run variables, marker, agent backend) */
  env?: Record<string, string>;
  /** Host environment (tests); default process.env */
  host?: NodeJS.ProcessEnv;
}

/**
 * The environment of a process of a sandboxed run: agent-fab's own variables, the small fixed set
 * of SANDBOX_BASE_ENV, the names in sandboxEnv, and the variables the caller passes for the run.
 * HOME, TMPDIR and XDG_* point into the run's home and temporary directory in its box. Values of
 * host variables are copied, never logged here.
 */
export function sandboxEnvironment(options: SandboxEnvironmentOptions): Record<string, string> {
  const host = options.host ?? process.env;
  const env: Record<string, string> = {};
  for (const name of SANDBOX_BASE_ENV) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of options.names ?? []) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  // agent-fab's own variables for this process (run id, title, branches, marker, agent backend)
  Object.assign(env, options.env ?? {});
  // the run's own directories cannot be overridden by a passed-on name or a caller variable
  env.HOME = options.home;
  env.TMPDIR = options.tmpdir;
  env.XDG_CONFIG_HOME = join(options.home, ".config");
  env.XDG_DATA_HOME = join(options.home, ".local/share");
  env.XDG_CACHE_HOME = join(options.home, ".cache");
  env.XDG_STATE_HOME = join(options.home, ".local/state");
  Object.assign(env, sandboxGitConfig());
  // the host's LFS objects are not in the box: such a file stays a pointer, and the checkout does not fail
  env.GIT_LFS_SKIP_DOWNLOAD_ERRORS = "1";
  // the agent commits as itself without the person's git settings
  env.GIT_AUTHOR_NAME = "agent-fab";
  env.GIT_AUTHOR_EMAIL = "agent-fab@localhost";
  env.GIT_COMMITTER_NAME = "agent-fab";
  env.GIT_COMMITTER_EMAIL = "agent-fab@localhost";
  return cleanEnv(env) as Record<string, string>;
}

/** Why a name cannot be in sandboxEnv: the box sets it itself, or it is a login that stays on the host */
export function sandboxEnvProblem(name: string): string | undefined {
  if (/^(PATH|HOME|TMPDIR|SHELL|LD_PRELOAD|XDG_.*|GIT_(CONFIG|AUTHOR|COMMITTER)_.*|AGENT_FAB.*)$/.test(name)) return "agent-fab sets it itself in a sandbox";
  if (/^(GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|GLAB_TOKEN|SSH_AUTH_SOCK)$/.test(name)) return "this login stays on the host";
  return undefined;
}

/** What a run may take without sandboxMemory and sandboxCpus */
export const DEFAULT_LIMITS: SandboxLimits = { memory: 2 * 1024 ** 3, cpus: 2 };

/** Bytes of an amount of memory such as 2g, 1.5G or 512m; undefined when it is none */
export function parseMemory(text: string): number | undefined {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)([mg])$/i.exec(text.trim()) ?? [];
  const bytes = Math.round(Number(amount) * 1024 ** (unit?.toLowerCase() === "g" ? 3 : 2));
  return bytes > 0 ? bytes : undefined;
}

/** Names of sandboxEnv whose variables are not set on the host; without duplicates */
export function missingSandboxEnv(names: readonly string[], host: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(names)].filter((name) => host[name] === undefined);
}
