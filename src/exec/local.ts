// Real executors: the agent backend (pi, see pi-backend.ts), shell commands in the worktree, checkpoints via git.

import { spawn } from "node:child_process";
import type { AgentBackend, CommandOptions, CommandResult, Executors } from "../engine/types.ts";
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
  /** Runs the agent and prompt nodes */
  backend: AgentBackend;
}

export function createLocalExecutors(options: LocalExecutorOptions): Executors {
  const { backend } = options;
  return {
    openSession: (sessionOptions) => backend.openSession(sessionOptions),
    ...(backend.prepare ? { prepareAgent: (node, graph) => backend.prepare!(node, graph) } : {}),
    runCommand: runShell,
    checkpoint: (cwd, message) => commitAll(cwd, message),
    tag: (cwd, name, message) => tagHead(cwd, name, message),
    head: (cwd) => headCommit(cwd),
  };
}
