// Real executors: the agent backends (pi, see pi-backend.ts), shell commands in the worktree, checkpoints via git.

import { type AgentBackend, type CommandOptions, type CommandResult, type Executors, type LlmSession, type LlmSessionOptions, ModelError } from "../engine/types.ts";
import { type GitTarget, commitAll, headCommit, tagHead } from "./git.ts";
import { KILL_GRACE_MS } from "./process-group.ts";
import { FAB_MARKER } from "../env.ts";
import { noneProvider, type Sandbox } from "./sandbox.ts";

export { KILL_GRACE_MS };

const MAX_OUTPUT = 200_000;

/** Runs a command stage inside a sandbox */
export function runShellIn(sandbox: Sandbox, options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [cmd, args] = options.language === "python" ? ["python3", ["-c", options.script]] : ["/bin/sh", ["-c", options.script]];
    // command stages get /dev/null as standard input, as before sandboxes (rg without a path reads it otherwise)
    const proc = sandbox.spawn(cmd, args, {
      stdin: "none",
      env: { ...options.env, ...FAB_MARKER },
      ...(options.onRefusedHost ? { onRefusedHost: options.onRefusedHost } : {}),
    });
    let output = "";
    let timedOut = false;
    let settled = false;
    let stopping: Promise<void> | undefined;
    const finish = async ({ code, error }: { code: number | null; error?: Error }) => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      // a stopped command is not over until its whole process group is gone (including SIGTERM-ignoring children)
      if (stopping) await stopping;
      if (settled) return;
      settled = true;
      if (error) output += `\n${error.message}`;
      resolve({ exitCode: code, output, timedOut });
    };
    const stop = (): Promise<void> => {
      if (!stopping) {
        stopping = proc.stop().catch(() => {});
        // a stopped command must not wait for survivors that keep its stdout/stderr open
        void Promise.all([stopping, proc.exited ?? proc.exit]).then(
          ([, result]) => finish(result),
          () => finish({ code: null }),
        );
      }
      return stopping;
    };
    const onData = (d: Buffer | string) => {
      const text = typeof d === "string" ? d : d.toString();
      output = (output + text).slice(-MAX_OUTPUT);
      options.onOutput(text);
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          void stop();
        }, options.timeoutMs)
      : undefined;
    const onAbort = () => {
      void stop();
    };
    if (options.signal.aborted) void stop();
    else options.signal.addEventListener("abort", onAbort, { once: true });
    void proc.exit.then((result) => finish(result));
  });
}

/** Runs a command stage without a run's sandbox: the none provider in its working directory */
export function runShell(options: CommandOptions): Promise<CommandResult> {
  return noneProvider.open({ id: options.env?.AGENT_FAB_RUN_ID ?? "local", worktree: options.cwd }).then((sandbox) => runShellIn(sandbox, options));
}

export interface LocalExecutorOptions {
  /** Run the agent and prompt nodes; the first is the default (a node picks another with agent=) */
  backends: readonly AgentBackend[];
  /** The run's sandbox, opened once; default: the none provider at the command's or session's cwd */
  sandbox?: () => Promise<Sandbox> | Sandbox;
  /**
   * Where the run's git runs: default the worktree path on the host (none). A sandboxed run gives
   * its target so checkpoints and HEAD run in the sandbox and version tags in the main repo.
   */
  git?: () => Promise<GitTarget> | GitTarget;
}

/** The backend an agent attribute names; undefined names the first (the default) */
export function pickBackend(backends: readonly AgentBackend[], agent: string | undefined): AgentBackend {
  const backend = agent === undefined ? backends[0] : backends.find((b) => b.id === agent);
  if (!backend) {
    const known = backends.map((b) => b.id).join(", ") || "none";
    throw new ModelError(agent === undefined ? "No agent backend configured" : `Unknown agent "${agent}" (available: ${known})`);
  }
  return backend;
}

export function createLocalExecutors(options: LocalExecutorOptions): Executors {
  const { backends } = options;
  let sandboxPromise: Promise<Sandbox> | undefined;
  const sandboxFor = (run: { id: string; worktree: string }): Promise<Sandbox> => {
    if (!options.sandbox) return noneProvider.open(run);
    if (!sandboxPromise) {
      const pending = Promise.resolve().then(() => options.sandbox!());
      sandboxPromise = pending;
      // if opening failed, the next stage tries again instead of reusing the rejected promise
      void pending.catch(() => {
        if (sandboxPromise === pending) sandboxPromise = undefined;
      });
    }
    return sandboxPromise;
  };
  return {
    ...(backends[0] ? { defaultAgent: backends[0].id } : {}),
    openSession: async (sessionOptions: LlmSessionOptions) => {
      const backend = pickBackend(backends, sessionOptions.agent);
      const sandbox = await sandboxFor({ id: sessionOptions.runId, worktree: sessionOptions.cwd });
      const open = backend.openSession as (options: LlmSessionOptions, sandbox?: Sandbox) => Promise<LlmSession>;
      return open.call(backend, sessionOptions, sandbox);
    },
    runCommand: async (commandOptions: CommandOptions) => {
      const sandbox = await sandboxFor({ id: commandOptions.env?.AGENT_FAB_RUN_ID ?? "command", worktree: commandOptions.cwd });
      return runShellIn(sandbox, commandOptions);
    },
    checkpoint: async (cwd, message) => commitAll(options.git ? await options.git() : cwd, message),
    tag: async (cwd, name, message) => tagHead(options.git ? await options.git() : cwd, name, message),
    head: async (cwd) => headCommit(options.git ? await options.git() : cwd),
  };
}
