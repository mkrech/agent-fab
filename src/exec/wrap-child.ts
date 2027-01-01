// A process of the host as the sandbox interface sees it, kept separate from sandbox.ts so that
// providers can import it without a module cycle.

import type { ChildProcess } from "node:child_process";
import { stopProcessGroup } from "./process-group.ts";
import type { SandboxExit, SandboxProcess } from "./sandbox.ts";

/** A process of the host as a SandboxProcess; it has to be started detached, so that stop() ends its group */
export function wrapChild(child: ChildProcess, graceMs?: number): SandboxProcess {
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
    stop: () => stopProcessGroup(child, graceMs),
  };
}
