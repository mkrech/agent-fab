// Real executors: the agent backends (pi, see pi-backend.ts), shell commands in the worktree, checkpoints via git.

import { spawn } from "node:child_process";
import { type AgentBackend, type CommandOptions, type CommandResult, type Executors, ModelError } from "../engine/types.ts";
import { commitAll, headCommit, tagHead } from "./git.ts";
import { KILL_GRACE_MS, signalProcessGroup } from "./process-group.ts";

export { KILL_GRACE_MS };

const MAX_OUTPUT = 200_000;

export function runShell(options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [cmd, args] = options.language === "python" ? ["python3", ["-c", options.script]] : ["/bin/sh", ["-c", options.script]];
    // detached: own process group, so a timeout or cancel reaches everything the script started
    // (npm test, gh pr checks, a nested sh). Killing only the shell would leave its children
    // running, and they keep stdout/stderr open, so "close" would wait for them.
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      // PI_FAB last: the marker cannot be overridden (same order as for pi in pi-rpc.ts)
      env: { ...process.env, ...options.env, PI_FAB: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals) => void signalProcessGroup(child.pid, sig);
    const stop = () => {
      if (killTimer) return;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };
    const onData = (d: Buffer) => {
      const text = d.toString();
      output = (output + text).slice(-MAX_OUTPUT);
      options.onOutput(text);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeoutMs)
      : undefined;
    const onAbort = () => stop();
    if (options.signal.aborted) stop();
    else options.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      output += `\n${err.message}`;
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, output, timedOut });
    });
  });
}

export interface LocalExecutorOptions {
  /** Run the agent and prompt nodes; the first is the default (a node picks another with agent=) */
  backends: readonly AgentBackend[];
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
  return {
    ...(backends[0] ? { defaultAgent: backends[0].id } : {}),
    openSession: (sessionOptions) => pickBackend(backends, sessionOptions.agent).openSession(sessionOptions),
    prepareAgent: (node, graph, agent) => pickBackend(backends, agent).prepare?.(node, graph) ?? {},
    runCommand: runShell,
    checkpoint: (cwd, message) => commitAll(cwd, message),
    tag: (cwd, name, message) => tagHead(cwd, name, message),
    head: (cwd) => headCommit(cwd),
  };
}
