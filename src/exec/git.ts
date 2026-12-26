// git helpers: worktrees per run, checkpoints, diffstat, merge. All calls without a shell (execFile).

import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DiffStat } from "../engine/types.ts";
import { sandboxGitConfig, type Sandbox, type SandboxGitPaths } from "./sandbox.ts";

const execFileAsync = promisify(execFile);

/** agent-fab's own commits and tags run no hook, not from .git/hooks nor from core.hooksPath */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** Git settings for git commands agent-fab starts inside a sandbox (no automatic clean-up) */
const SANDBOX_GIT = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];

/**
 * Where git of a run runs. For none (`sandboxed: false`), commands affecting the worktree run on
 * the host in it, as before. For a sandboxed run, worktree commands run in its sandbox and host
 * git works only in the main repo, on the run's branch (`run/<id>`).
 */
export interface GitTarget {
  /** Main repo (host) */
  repo: string;
  /** The run's worktree on the host (never a host git cwd when sandboxed) */
  worktree: string;
  /** The run's branch in the main repo, e.g. run/<id> */
  branch: string;
  /** The run's id, used for commits agent-fab makes before a diff or merge */
  id: string;
  /** Any provider but none */
  sandboxed: boolean;
  /** The run's open sandbox; required when sandboxed for commands that touch the worktree */
  sandbox?: Sandbox;
}

/** A plain worktree path on the host (none) or a run's git target */
type Worktree = string | GitTarget;

function asTarget(target: Worktree): GitTarget {
  if (typeof target !== "string") return target;
  return { repo: target, worktree: target, branch: "", id: "", sandboxed: false };
}

function requireSandbox(target: GitTarget): Sandbox {
  if (!target.sandbox) throw new GitError(`git for run ${target.id} needs its open sandbox`);
  return target.sandbox;
}

function gitFailure(args: readonly string[], result: { stderr: string; stdout: string; code: number | null; error?: Error }): GitError {
  const why = (result.stderr || result.stdout || result.error?.message || "").trim() || `exit ${result.code ?? "?"}`;
  return new GitError(`git ${args.join(" ")}: ${why}`);
}

interface SandboxGitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const MAX_GIT_OUTPUT = 32 * 1024 * 1024;

/** Run git in a sandbox with no automatic clean-up, collecting its output */
function spawnGitInSandbox(sandbox: Sandbox, args: string[]): Promise<SandboxGitResult> {
  return new Promise((resolveRun) => {
    const proc = sandbox.spawn("git", args, { stdin: "none", env: sandboxGitConfig() });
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
        resolveRun({ code: code ?? 1, stdout, stderr: "git output exceeds 32 MB", ...(error ? { error } : {}) });
      } else {
        resolveRun({ code, stdout, stderr, ...(error ? { error } : {}) });
      }
    });
  });
}

/** Run git inside a sandbox; throws GitError on a non-zero exit */
export async function gitInSandbox(sandbox: Sandbox, args: string[]): Promise<string> {
  const full = [...SANDBOX_GIT, ...args];
  const result = await spawnGitInSandbox(sandbox, full);
  if (result.code !== 0 || result.error) throw gitFailure(args, result);
  return result.stdout;
}

/**
 * Stage everything a checkpoint should commit inside a sandbox, without tripping over non-regular
 * bubblewrap mount points (.bashrc, .gitconfig, …) on Linux. `git add -A --ignore-errors` still
 * exits non-zero when it skips such a file on Linux, so tracked changes/deletions go through
 * `add -u` and untracked regular files/symlinks through `ls-files --others` (which ignores
 * non-regular entries) and an explicit path list. Genuine add errors still fail.
 */
async function stageAllInSandbox(sandbox: Sandbox): Promise<void> {
  await gitInSandbox(sandbox, ["add", "-u"]);
  const listing = await gitInSandbox(sandbox, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const paths = listing.split("\0").filter((path) => path !== "");
  for (let i = 0; i < paths.length; i += 500) {
    await gitInSandbox(sandbox, ["--literal-pathspecs", "add", "--", ...paths.slice(i, i + 500)]);
  }
}

async function gitInSandboxTry(sandbox: Sandbox, args: string[]): Promise<SandboxGitResult> {
  return spawnGitInSandbox(sandbox, [...SANDBOX_GIT, ...args]);
}

/** The git dir of a linked worktree, read from its .git file without running git there */
function linkedWorktreeGitDir(worktree: string): string | undefined {
  const pointer = join(worktree, ".git");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(pointer);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink()) return undefined;
  if (st.isDirectory()) return pointer;
  if (!st.isFile()) return undefined;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(pointer, "utf8"));
    return m ? resolve(worktree, m[1]!) : undefined;
  } catch {
    return undefined;
  }
}

/** The main checkout root of a repo, also when repo itself is a linked worktree */
function mainWorktreeOf(repo: string, commonDir: string): string | undefined {
  try {
    const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
    for (const line of listing.split("\n")) {
      if (line.startsWith("worktree ")) return resolve(line.slice("worktree ".length).trim());
    }
  } catch {
    // fall through to the common git directory
  }
  return basename(commonDir) === ".git" ? dirname(commonDir) : undefined;
}

/**
 * The paths in the main repo's .git a sandboxed run may write to: objects, refs/heads/run,
 * logs/refs/heads/run and its own directory under worktrees/, but there not gitdir, commondir or
 * config.worktree; the worktree's .git file stays read-only.
 */
export function sandboxGitPaths(repo: string, worktree: string): SandboxGitPaths {
  const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repo, encoding: "utf8" }).trim();
  const dir = resolve(repo, raw);
  const mainWorktree = mainWorktreeOf(repo, dir);
  const worktreeGitDir = linkedWorktreeGitDir(worktree) ?? join(dir, "worktrees", basename(worktree));
  return {
    dir,
    ...(mainWorktree ? { mainWorktree } : {}),
    write: [join(dir, "objects"), join(dir, "refs", "heads", "run"), join(dir, "logs", "refs", "heads", "run"), worktreeGitDir],
    readOnly: [join(worktreeGitDir, "gitdir"), join(worktreeGitDir, "commondir"), join(worktreeGitDir, "config.worktree"), join(worktree, ".git")],
  };
}

/** Why a repo cannot use a sandbox provider (undefined: it can): reftable stores all branches together */
export async function reftableBlocker(repo: string): Promise<string | undefined> {
  let format: string;
  try {
    format = (await execFileAsync("git", ["config", "--local", "--get", "extensions.refStorage"], { cwd: repo })).stdout.trim().toLowerCase();
  } catch {
    return undefined;
  }
  if (format !== "reftable") return undefined;
  return (
    "The repo uses the reftable format, whose branches cannot be protected one by one in a sandbox. " +
    'agent-fab needs the files ref backend; use a repo with git init --ref-format=files, or set "sandbox": "none" in .board/config.json, then restart the daemon.'
  );
}

/** One configured git program that could run on the host: filter clean/smudge/process, merge driver, diff command/textconv or diff.external */
export interface ConfiguredGitProgram {
  key: string;
  /** Filter/merge/diff driver name, or "diff.external" for diff.external */
  name: string;
  command: string;
}

/** Read the configured filter, merge and diff programs from all git config levels */
async function configuredGitPrograms(repo: string): Promise<ConfiguredGitProgram[]> {
  const { stdout } = await execFileAsync("git", ["config", "-z", "--list"], { cwd: repo, maxBuffer: 32 * 1024 * 1024 });
  const out: ConfiguredGitProgram[] = [];
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const at = record.indexOf("\n");
    const key = at === -1 ? record : record.slice(0, at);
    const command = at === -1 ? "" : record.slice(at + 1);
    const lower = key.toLowerCase();
    if (lower === "diff.external") {
      out.push({ key, name: "diff.external", command });
      continue;
    }
    const m = /^(?:filter|merge|diff)\.(.+)\.[^.]+$/i.exec(key);
    if (!m) continue;
    const variable = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
    if (
      (lower.startsWith("filter.") && (variable === "clean" || variable === "smudge" || variable === "process")) ||
      (lower.startsWith("merge.") && variable === "driver") ||
      (lower.startsWith("diff.") && (variable === "command" || variable === "textconv"))
    ) {
      out.push({ key, name: m[1]!, command });
    }
  }
  return out;
}

/** Is this command plainly git-lfs, "git lfs" or git-crypt (no shell operators)? */
export function isPlainAllowedFilterCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  if (/[;&|<>()`$\n\r\\]/.test(cmd)) return false;
  return /^(?:git-lfs|git[ \t]+lfs|git-crypt)(?:[ \t]|$)/.test(cmd);
}

/**
 * Why a sandbox cannot use this repo's git configuration (undefined: it can): every configured
 * filter, merge or diff program must be plainly git-lfs, "git lfs" or git-crypt, or its name must
 * be listed in sandboxFilters. A config that cannot be read is refused too.
 */
export async function sandboxFilterBlocker(repo: string, allowed: readonly string[]): Promise<string | undefined> {
  let programs: ConfiguredGitProgram[];
  try {
    programs = await configuredGitPrograms(repo);
  } catch (err) {
    return `Could not read the repo's git configuration to check its filters: ${(err as Error).message}. No sandboxed run starts until it can be read; fix the configuration and restart the daemon.`;
  }
  const allowedNames = new Set(allowed);
  const bad = programs.filter((program) => !isPlainAllowedFilterCommand(program.command) && !allowedNames.has(program.name));
  if (bad.length === 0) return undefined;
  const entries = bad.map((program) => `${program.key} = ${JSON.stringify(program.command)}`).join("; ");
  const names = [...new Set(bad.map((program) => program.name))];
  const quoted = names.map((name) => `"${name}"`).join(", ");
  return (
    `The repo configures git filter/merge/diff programs that a sandboxed run must not run on the host until trusted: ${entries}. ` +
    `No sandboxed run starts with them. If you trust ${names.length === 1 ? "it" : "them"}, add ${quoted} to "sandboxFilters" in .board/config.json (in the main checkout), ` +
    'or remove the configuration from git; only plain git-lfs, "git lfs" and git-crypt are allowed without listing. ' +
    "List a name only if its command runs no file of the repo: a run could change that file, and the command would then run it on the host during the merge."
  );
}

/** Extra git config arguments for host commands when hooks must not run */
function safetyConfig(safety: MergeSafetyOptions): string[] {
  return safety.noHooks ? [...NO_HOOKS, "-c", "core.fsmonitor=false"] : [];
}

/** Environment that disables git hooks for host git commands in a child process (e.g. a delivery push) */
export function noHooksEnv(): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
  };
}

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(" ")}: ${(e.stderr || e.message).trim()}`);
  }
}

/** Oldest git that agent-fab supports: mergeConflicts needs `git merge-tree --write-tree` (2.38) */
export const MIN_GIT_VERSION: readonly [number, number] = [2, 38];

/** Parse `git --version` output ("git version 2.43.0", "git version 2.39.3 (Apple Git-146)") */
export function parseGitVersion(text: string): [number, number] | undefined {
  const m = /git version (\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Throws a GitError with a clear message if git is missing or older than MIN_GIT_VERSION */
export async function checkGitVersion(): Promise<void> {
  let text: string;
  try {
    text = (await execFileAsync("git", ["--version"])).stdout;
  } catch {
    throw new GitError("git was not found in PATH");
  }
  const version = parseGitVersion(text);
  if (!version) return; // unknown format: do not block, merge errors still explain themselves
  if (!isSupportedGitVersion(version)) {
    const [minMajor, minMinor] = MIN_GIT_VERSION;
    throw new GitError(`agent-fab needs git ≥ ${minMajor}.${minMinor} (for git merge-tree --write-tree), found ${version.join(".")}. Please update git.`);
  }
}

export function isSupportedGitVersion([major, minor]: readonly [number, number]): boolean {
  const [minMajor, minMinor] = MIN_GIT_VERSION;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
}

export async function currentBranch(repo: string): Promise<string> {
  const name = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (name === "HEAD") throw new GitError("The repo is in detached HEAD state; please check out a branch");
  return name;
}

export async function hasCommits(repo: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** No changes to tracked files; untracked files (e.g. .board/) do not interfere with a merge */
export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])).trim() === "";
}

/**
 * Worktree of a run: `<dir>/<repo>-run-<id>`. dir defaults to the repo's parent directory;
 * the repo name stays in the folder name, so one directory can hold runs of several repos.
 */
export function worktreePathFor(repo: string, runId: string, dir?: string): string {
  return join(dir ?? dirname(repo), `${basename(repo)}-run-${runId}`);
}

export async function createWorktree(repo: string, path: string, branch: string, base: string, safety: MergeSafetyOptions = {}): Promise<void> {
  if (existsSync(path)) throw new GitError(`Path already exists: ${path}`);
  await git(repo, [...safetyConfig(safety), "worktree", "add", "-b", branch, path, base]);
}

/** Check out ref in a detached short-lived worktree, without hooks when asked */
export async function addDetachedWorktree(repo: string, path: string, ref: string, safety: MergeSafetyOptions = {}): Promise<void> {
  await git(repo, [...safetyConfig(safety), "worktree", "add", "--detach", path, ref]);
}

/**
 * Commit all changes; false if there was nothing to commit. Inside a sandboxed run the commit is
 * made in its sandbox; a host command works in the worktree only for none.
 */
export async function commitAll(target: Worktree, message: string): Promise<boolean> {
  const t = asTarget(target);
  const cwd = t.worktree;
  // a merge in progress (e.g. the update stopped at conflicts) is left alone: adding everything
  // would commit the conflict markers as a resolved merge; the stage resolving it commits it
  if (await mergeInProgress(t)) return false;
  const commitArgs = [...NO_HOOKS, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "commit", "-q", "-m", message];
  if (t.sandboxed) {
    const sandbox = requireSandbox(t);
    await stageAllInSandbox(sandbox);
    if ((await gitInSandbox(sandbox, ["diff", "--cached", "--name-only"])).trim() === "") return false;
    await gitInSandbox(sandbox, commitArgs);
    return true;
  }
  await git(cwd, ["add", "-A"]);
  if ((await git(cwd, ["diff", "--cached", "--name-only"])).trim() === "") return false;
  await git(cwd, commitArgs);
  return true;
}

/** Is a merge in progress in the worktree (MERGE_HEAD exists)? */
export async function mergeInProgress(target: Worktree): Promise<boolean> {
  const t = asTarget(target);
  if (t.sandboxed) {
    const result = await gitInSandboxTry(requireSandbox(t), ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return result.code === 0 && !result.error;
  }
  try {
    await git(t.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** mergeInProgress synchronously (for checks the board makes before acting) */
export function mergeInProgressSync(target: Worktree): boolean {
  const t = asTarget(target);
  if (t.sandboxed) {
    // read the worktree's git dir without running git there: MERGE_HEAD exists while a merge is open
    const gitDir = linkedWorktreeGitDir(t.worktree);
    return gitDir !== undefined && existsSync(join(gitDir, "MERGE_HEAD"));
  }
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: t.worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/** Abort a merge in progress (a failed update): in the sandbox for a sandboxed run, else in the worktree */
export async function abortMerge(target: Worktree): Promise<void> {
  const t = asTarget(target);
  if (t.sandboxed) {
    await gitInSandbox(requireSandbox(t), [...NO_HOOKS, "merge", "--abort"]);
    return;
  }
  await git(t.worktree, ["merge", "--abort"]);
}

/** Commit changes not committed yet inside a sandboxed run before a diff or merge needs them */
async function commitPendingFor(target: GitTarget): Promise<void> {
  if (!target.sandboxed) return;
  await commitAll(target, `agent-fab(${target.id}): changes before diff or merge`);
}

export function parseShortstat(text: string): DiffStat {
  const num = (re: RegExp) => Number(re.exec(text)?.[1] ?? 0);
  return {
    files: num(/(\d+) files? changed/),
    added: num(/(\d+) insertions?\(\+\)/),
    removed: num(/(\d+) deletions?\(-\)/),
  };
}

/** The output of git diff --stat --patch: its size, and the patch without the --stat before it */
export function splitPatch(text: string): { size: DiffStat; patch: string } {
  const at = text.search(/^diff --git /m);
  const stat = at === -1 ? text : text.slice(0, at);
  return { size: parseShortstat(stat.trimEnd().split("\n").at(-1)!), patch: at === -1 ? "" : text.slice(at) };
}

/**
 * Diff of the worktree (including uncommitted changes) against the base branch. For a sandboxed
 * run, changes not committed yet are committed in its sandbox first, unless `commitPending` is
 * false (the background size refresh, which must not race the run's own commits).
 */
export async function diffStat(target: Worktree, base: string, options: { commitPending?: boolean } = {}): Promise<DiffStat> {
  const t = asTarget(target);
  if (t.sandboxed) {
    if (options.commitPending !== false) await commitPendingFor(t);
    const mergeBase = (await git(t.repo, ["merge-base", base, t.branch])).trim();
    return parseShortstat(await git(t.repo, ["diff", "--shortstat", "--no-textconv", "--no-ext-diff", mergeBase, t.branch]));
  }
  const mergeBase = (await git(t.worktree, ["merge-base", base, "HEAD"])).trim();
  // Untracked files are not counted: intent-to-add would be invasive, so only known files
  return parseShortstat(await git(t.worktree, ["diff", "--shortstat", mergeBase]));
}

/**
 * Does the run branch have committed changes against the base branch? What a pull/merge request
 * would contain (pr-create.sh pushes HEAD); uncommitted changes do not count.
 */
export async function hasCommittedChanges(target: Worktree, base: string): Promise<boolean> {
  const t = asTarget(target);
  const cwd = t.sandboxed ? t.repo : t.worktree;
  const head = t.sandboxed ? t.branch : "HEAD";
  const mergeBase = (await git(cwd, ["merge-base", base, head])).trim();
  try {
    await execFileAsync("git", ["diff", "--quiet", ...(t.sandboxed ? ["--no-textconv", "--no-ext-diff"] : []), mergeBase, head], { cwd });
    return false;
  } catch (err) {
    if ((err as { code?: number }).code === 1) return true; // --quiet: 1 = differences
    throw err;
  }
}

/** hasCommittedChanges, synchronously (for checks the TUI makes before asking) */
export function hasCommittedChangesSync(target: Worktree, base: string): boolean {
  const t = asTarget(target);
  const cwd = t.sandboxed ? t.repo : t.worktree;
  const head = t.sandboxed ? t.branch : "HEAD";
  const mergeBase = execFileSync("git", ["merge-base", base, head], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    execFileSync("git", ["diff", "--quiet", ...(t.sandboxed ? ["--no-textconv", "--no-ext-diff"] : []), mergeBase, head], { cwd, stdio: "ignore" });
    return false;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return true; // --quiet: 1 = differences
    throw err;
  }
}

/** What git apply needs, whatever the user's git config says: binary files in full, the usual a/ and b/ */
const FOR_APPLY = ["--binary", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * The changes of the worktree against the base branch, their --stat first. To read, or with forApply as
 * a patch that git apply takes (a changed binary file is in it in full, which nobody wants to read).
 */
export async function diffText(target: Worktree, base: string, forApply = false): Promise<string> {
  const t = asTarget(target);
  if (t.sandboxed) {
    await commitPendingFor(t);
    const mergeBase = (await git(t.repo, ["merge-base", base, t.branch])).trim();
    return git(t.repo, ["diff", "--stat", "--patch", "--no-color", "--no-ext-diff", "--no-textconv", ...(forApply ? FOR_APPLY : []), mergeBase, t.branch]);
  }
  const mergeBase = (await git(t.worktree, ["merge-base", base, "HEAD"])).trim();
  return git(t.worktree, ["diff", "--stat", "--patch", "--no-color", "--no-ext-diff", ...(forApply ? FOR_APPLY : []), mergeBase]);
}

/**
 * What a merged run changed, from its merge commit (named after the run, see RunManager.merge):
 * its branch is gone. undefined if no branch here has that commit, e.g. after a pull request.
 */
export async function mergedRunDiff(repo: string, runId: string, options: { sandboxed?: boolean } | boolean = {}): Promise<string | undefined> {
  let sandboxed = typeof options === "boolean" ? options : options.sandboxed;
  if (sandboxed === undefined) {
    // a saved run that was sandboxed may carry diff programs in its branch: do not run them
    try {
      const saved = JSON.parse(readFileSync(join(repo, ".board", "runs", `${runId}.json`), "utf8")) as { sandbox?: string };
      sandboxed = (saved.sandbox ?? "none") !== "none";
    } catch {
      sandboxed = false;
    }
  }
  const commit = (await git(repo, ["log", "--all", "--merges", "--fixed-strings", `--grep=, run ${runId}`, "--format=%H", "-1"])).trim();
  if (!commit) return undefined;
  const diffArgs = ["diff", "--stat", "--patch", "--no-color", ...(sandboxed ? ["--no-ext-diff", "--no-textconv"] : []), `${commit}^1`, commit];
  return git(repo, diffArgs);
}

/**
 * Merge the run branch into the base branch. Prerequisite: the base branch is checked out in the
 * main checkout and there are no pending changes.
 */
/** Files that would conflict when merging branch into base (without touching the working directory) */
export async function mergeConflicts(repo: string, base: string, branch: string): Promise<string[]> {
  try {
    await execFileAsync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, branch], { cwd: repo });
    return [];
  } catch (err) {
    // Exit code 1 = conflicts; stdout: tree OID, then the conflicting files
    const e = err as { code?: number; stdout?: string; stderr?: string; message: string };
    if (e.code === 1 && typeof e.stdout === "string" && e.stdout.trim()) {
      return e.stdout.trim().split("\n").slice(1).filter(Boolean);
    }
    throw new GitError(`git merge-tree: ${(e.stderr || e.message).trim()}`);
  }
}

/**
 * How a run branch stands against its base: how many commits of the base it lacks (0 = up to
 * date), and which files would conflict when merging it now (merge-tree, nothing is touched).
 */
export async function baseStatus(repo: string, base: string, branch: string): Promise<{ behind: number; conflicts: string[] }> {
  const behind = Number((await git(repo, ["rev-list", "--count", `${branch}..${base}`])).trim()) || 0;
  const conflicts = behind > 0 ? await mergeConflicts(repo, base, branch) : [];
  return { behind, conflicts };
}

export class MergeConflictError extends GitError {
  readonly files: string[];
  constructor(branch: string, base: string, files: string[]) {
    super(`Merge conflict between ${branch} and ${base} in: ${files.join(", ")}. Nothing changed.`);
    this.name = "MergeConflictError";
    this.files = files;
  }
}

/**
 * Untracked files in the main checkout that the branch creates relative to base. git merge would
 * not overwrite them and abort; merge-tree does not see the working directory.
 * git overwrites ignored files (.gitignore, .git/info/exclude) without asking, so they do not count.
 */
export async function untrackedCollisions(repo: string, base: string, branch: string, options: { noTextconv?: boolean } = {}): Promise<string[]> {
  const untracked = new Set(lines(await git(repo, ["ls-files", "--others", "--exclude-standard"])));
  if (untracked.size === 0) return [];
  const added = lines(
    await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=A", ...(options.noTextconv ? ["--no-textconv", "--no-ext-diff"] : []), base, branch]),
  );
  return added.filter((f) => untracked.has(f));
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

export class UntrackedCollisionError extends GitError {
  readonly files: string[];
  constructor(files: string[]) {
    super(
      `Untracked in the repo, but the run creates them: ${files.join(", ")}. ` +
        "git would overwrite them, so nothing was changed. Please move or delete them and merge again.",
    );
    this.name = "UntrackedCollisionError";
    this.files = files;
  }
}

export interface MergeSafetyOptions {
  /** Disable all hooks (a sandboxed run's hooks must not run on the host) */
  noHooks?: boolean;
  /** The merge comes from a sandboxed run: host diff checks must not run textconv/external diff programs */
  sandboxed?: boolean;
}

export async function mergeRun(repo: string, branch: string, base: string, message: string, safety: MergeSafetyOptions = {}): Promise<void> {
  const head = await currentBranch(repo);
  if (head !== base) throw new GitError(`"${head}" is checked out in the repo, not the base branch "${base}"`);
  if (!(await isClean(repo))) throw new GitError("The repo has uncommitted changes to tracked files; please commit or stash them first");
  const collisions = await untrackedCollisions(repo, base, branch, { noTextconv: safety.sandboxed === true });
  if (collisions.length > 0) throw new UntrackedCollisionError(collisions);
  const conflicts = await mergeConflicts(repo, base, branch);
  if (conflicts.length > 0) throw new MergeConflictError(branch, base, conflicts);
  const extra = safetyConfig(safety);
  try {
    await git(repo, [...extra, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "merge", "--no-ff", "--no-edit", "-m", message, branch]);
  } catch (err) {
    await git(repo, [...extra, "merge", "--abort"]).catch(() => {});
    throw new GitError(`Merge failed and aborted: ${(err as Error).message}`);
  }
}

/** Branches checked out in the repo's worktrees (the main checkout included), with the worktree's path */
export async function checkedOutBranches(repo: string): Promise<Map<string, string>> {
  const out = await git(repo, ["worktree", "list", "--porcelain"]);
  const branches = new Map<string, string>();
  let path = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/")) branches.set(line.slice("branch refs/heads/".length), path);
  }
  return branches;
}

/**
 * Merge `ref` into the branch `base` without checking it out: the same merge commit as
 * `git merge --no-ff`, built with merge-tree and commit-tree, and base moved to it only if it has
 * not moved meanwhile. For a base that no worktree has checked out (a checked-out one would be
 * left behind its own branch); refuses conflicts, changing nothing. Returns the merge commit.
 */
export async function mergeIntoBranch(repo: string, ref: string, base: string, message: string, safety: MergeSafetyOptions = {}): Promise<string> {
  const where = (await checkedOutBranches(repo)).get(base);
  if (where) {
    throw new GitError(
      `"${base}" is checked out in ${where}, which would fall behind its own branch. ` +
        `Merge ${ref} there (git merge --no-ff ${ref}) or check out another branch there; nothing was merged`,
    );
  }
  if (!(await branchExists(repo, base))) throw new GitError(`The base branch "${base}" does not exist (any more); nothing was merged`);
  const old = (await git(repo, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${base}^{commit}`])).trim();
  const theirs = (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
  let tree: string;
  try {
    const { stdout } = await execFileAsync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", old, theirs], { cwd: repo });
    tree = stdout.trim();
  } catch (err) {
    // exit code 1 = conflicts; stdout: tree OID, then the conflicting files
    const e = err as { code?: number; stdout?: string; stderr?: string; message: string };
    if (e.code === 1 && typeof e.stdout === "string" && e.stdout.trim()) {
      throw new MergeConflictError(ref, base, e.stdout.trim().split("\n").slice(1).filter(Boolean));
    }
    throw new GitError(`git merge-tree: ${(e.stderr || e.message).trim()}`);
  }
  const extra = safetyConfig(safety);
  const commit = (
    await git(repo, [...extra, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "commit-tree", tree, "-p", old, "-p", theirs, "-m", message])
  ).trim();
  // with the old value, git refuses if base moved since rev-parse
  try {
    await git(repo, [...extra, "update-ref", "-m", `agent-fab: merge ${ref}`, `refs/heads/${base}`, commit, old]);
  } catch (err) {
    const now = await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${base}^{commit}`]).then((s) => s.trim(), () => "");
    if (now !== old) throw new GitError(`"${base}" moved during the merge; nothing was merged, try again`);
    throw err;
  }
  return commit;
}

/** Does the branch exist (refs/heads/<name>)? */
export async function branchExists(repo: string, name: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${name}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export async function headCommit(target: Worktree): Promise<string> {
  const t = asTarget(target);
  if (t.sandboxed) return (await gitInSandbox(requireSandbox(t), ["rev-parse", "HEAD"])).trim();
  return (await git(t.worktree, ["rev-parse", "HEAD"])).trim();
}

/**
 * Set an annotated tag on HEAD (does not overwrite); returns the commit. For a sandboxed run the
 * tag is created on the host, in the main repo, for a commit of its run branch.
 */
export async function tagHead(target: Worktree, name: string, message: string): Promise<string> {
  const t = asTarget(target);
  if (t.sandboxed) {
    const commit = (await git(t.repo, ["rev-parse", `refs/heads/${t.branch}^{commit}`])).trim();
    await git(t.repo, [...NO_HOOKS, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "tag", "-a", name, "-m", message, commit]);
    return commit;
  }
  await git(t.worktree, [...NO_HOOKS, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "tag", "-a", name, "-m", message]);
  return headCommit(t.worktree);
}

/** Delete all tags with this prefix (e.g. run/<id>/) */
export async function deleteTags(repo: string, prefix: string, safety: MergeSafetyOptions = {}): Promise<string[]> {
  const tags = (await git(repo, ["tag", "-l", `${prefix}*`])).split("\n").map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0) await git(repo, [...safetyConfig(safety), "tag", "-d", ...tags]);
  return tags;
}

/** Delete a branch on the host; for a sandboxed run no hook of the repo runs for the ref change */
export async function deleteBranch(repo: string, branch: string, safety: MergeSafetyOptions = {}): Promise<void> {
  await git(repo, [...safetyConfig(safety), "branch", "-D", branch]);
}

export async function removeWorktree(repo: string, path: string, branch: string, deleteBranch: boolean, safety: MergeSafetyOptions = {}): Promise<void> {
  const extra = safetyConfig(safety);
  if (existsSync(path)) await git(repo, [...extra, "worktree", "remove", "--force", path]);
  else await git(repo, [...extra, "worktree", "prune"]).catch(() => {});
  if (deleteBranch) await git(repo, [...extra, "branch", "-D", branch]).catch(() => {});
}
