// How agent-fab runs git: on the host (git) and inside a run's sandbox (gitInSandbox). What it runs
// it for is in git.ts and box-git.ts.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { sandboxGitConfig } from "./sandbox-env.ts";
import type { Sandbox } from "./sandbox.ts";

const execFileAsync = promisify(execFile);

const MAX_GIT_OUTPUT = 32 * 1024 * 1024;

/** agent-fab's own commits and tags run no hook, not from .git/hooks nor from core.hooksPath */
export const NO_HOOKS: readonly string[] = ["-c", "core.hooksPath=/dev/null"];

/** Neither a hook nor a file system monitor runs: both are programs a run may have set */
export const NO_PROGRAMS: readonly string[] = [...NO_HOOKS, "-c", "core.fsmonitor=false"];

/** Settings of every git command agent-fab starts inside a sandbox: no program of the run, no automatic clean-up */
export const SANDBOX_GIT: readonly string[] = [...NO_PROGRAMS, "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

/** Run git on the host; `env` instead of the daemon's environment */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, env, maxBuffer: MAX_GIT_OUTPUT });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(" ")}: ${(e.stderr || e.message).trim()}`);
  }
}

/** Like git(), with text on standard input, and any output without a limit */
export function gitWithInput(cwd: string, args: string[], input: string, env?: NodeJS.ProcessEnv): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new GitError(`git ${args.join(" ")}: ${stderr.trim() || `exit ${code}`}`));
    });
    child.stdin.on("error", () => {}); // git may end before it read everything
    child.stdin.end(input);
  });
}

/** The commit of a ref on the host; undefined when there is none */
export async function commitOf(repo: string, ref: string): Promise<string | undefined> {
  return git(repo, [...NO_PROGRAMS, "rev-parse", "-q", "--verify", "--end-of-options", `${ref}^{commit}`]).then((out) => out.trim(), () => undefined);
}

/** The entries of `git config -z --list`, in git's order: of several with the same key the last one counts */
export function parseConfigList(stdout: string): { key: string; value: string }[] {
  return stdout.split("\0").filter(Boolean).map((record) => {
    const at = record.indexOf("\n");
    // a key without "=" is true for git, while an empty value is false
    return at === -1 ? { key: record, value: "true" } : { key: record.slice(0, at), value: record.slice(at + 1) };
  });
}

function gitFailure(args: readonly string[], result: { stderr: string; stdout: string; code: number | null; error?: Error }): GitError {
  const why = (result.stderr || result.stdout || result.error?.message || "").trim() || `exit ${result.code ?? "?"}`;
  return new GitError(`git ${args.join(" ")}: ${why}`);
}

interface SandboxResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Run a program in a sandbox, collecting its output */
export function runInSandbox(sandbox: Sandbox, command: string, args: string[]): Promise<SandboxResult> {
  return new Promise((resolveRun) => {
    const proc = sandbox.spawn(command, args, { stdin: "none", env: sandboxGitConfig() });
    let stdout = "";
    let stderr = "";
    let tooLarge = false;
    const add = (current: string, chunk: Buffer | string): string => {
      const text = typeof chunk === "string" ? chunk : chunk.toString();
      if (current.length + text.length > MAX_GIT_OUTPUT) tooLarge = true;
      return current.length >= MAX_GIT_OUTPUT ? current : current + text.slice(0, MAX_GIT_OUTPUT - current.length);
    };
    proc.stdout.on("data", (chunk: Buffer | string) => {
      stdout = add(stdout, chunk);
    });
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderr = add(stderr, chunk);
    });
    void proc.exit.then(({ code, error }) => {
      if (tooLarge) {
        resolveRun({ code: code ?? 1, stdout, stderr: `${command} output exceeds 32 MB`, ...(error ? { error } : {}) });
      } else {
        resolveRun({ code, stdout, stderr, ...(error ? { error } : {}) });
      }
    });
  });
}

/** Run git inside a sandbox; throws GitError on a non-zero exit */
export async function gitInSandbox(sandbox: Sandbox, args: string[]): Promise<string> {
  const result = await gitInSandboxTry(sandbox, args);
  if (result.code !== 0 || result.error) throw gitFailure(args, result);
  return result.stdout;
}

/** Run git inside a sandbox and return how it ended, also when it failed */
export async function gitInSandboxTry(sandbox: Sandbox, args: string[]): Promise<SandboxResult> {
  return runInSandbox(sandbox, "git", [...SANDBOX_GIT, ...args]);
}
