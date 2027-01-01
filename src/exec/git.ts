// git helpers: worktrees per run, checkpoints, diffstat, merge. All calls without a shell (execFile).

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DiffStat } from "../engine/types.ts";
import { type TakeCommitsOptions, takeCommits } from "./box-git.ts";
import { GitError, NO_HOOKS, NO_PROGRAMS, git, gitInSandbox, gitInSandboxTry, parseConfigList } from "./git-run.ts";
import type { Sandbox } from "./sandbox.ts";

export { GitError, git };
export { repoDriverBlocker } from "./git-drivers.ts";

const execFileAsync = promisify(execFile);

/**
 * Where git of a run runs. For none (`sandboxed: false`), commands affecting the worktree run on
 * the host in it, as before. For a sandboxed run they run in its box, whose repo is a clone of its
 * own, and host git works only in the main repo, on the run's branch (`run/<id>`). commitAll takes
 * the new commits out of the box, so everything that only reads the branch needs no box.
 */
export interface GitTarget extends TakeCommitsOptions {
  /** Main repo (host) */
  repo: string;
  /** The run's worktree on the host; empty for a sandboxed run, whose files are in its box */
  worktree: string;
  /** The run's branch in the main repo, e.g. run/<id> */
  branch: string;
  /** Any provider but none */
  sandboxed: boolean;
  /** The run's open sandbox; required when sandboxed for commands that touch the run's files */
  sandbox?: Sandbox;
}

/** A plain worktree path on the host (none) or a run's git target */
type Worktree = string | GitTarget;

function asTarget(target: Worktree): GitTarget {
  if (typeof target !== "string") return target;
  return { repo: target, worktree: target, branch: "", sandboxed: false };
}

function requireSandbox(target: GitTarget): Sandbox {
  if (!target.sandbox) throw new GitError(`git for ${target.branch} needs its open sandbox`);
  return target.sandbox;
}

/** Run git in the run's files: in the worktree on the host, or in its box */
function gitInFiles(target: GitTarget, args: string[]): Promise<string> {
  return target.sandboxed ? gitInSandbox(requireSandbox(target), args) : git(target.worktree, args);
}

/**
 * Only the run's branch leaves the box, but an agent may have switched to a branch of its own, or to
 * none: go back to the run's branch, with what was committed there. Refuses when that would leave
 * out commits of either.
 */
async function backToBranch(target: GitTarget): Promise<void> {
  const sandbox = requireSandbox(target);
  const ref = `refs/heads/${target.branch}`;
  const at = (await gitInSandboxTry(sandbox, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
  if (at === ref) return;
  const isIn = async (commit: string, other: string) => (await gitInSandboxTry(sandbox, ["merge-base", "--is-ancestor", commit, other])).code === 0;
  if (await isIn(ref, "HEAD")) await gitInSandbox(sandbox, ["checkout", "-q", "--no-track", "-B", target.branch]);
  else if (await isIn("HEAD", ref)) await gitInSandbox(sandbox, ["checkout", "-q", target.branch, "--"]);
  else {
    throw new GitError(
      `The run's box is on ${at.replace("refs/heads/", "") || "no branch"}, and that has parted from ${target.branch}: ` +
        `nothing was committed, and only ${target.branch} can be merged`,
    );
  }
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

/** Why a repo cannot use a sandbox provider (undefined: it can): the clone in a box needs the whole history */
export async function shallowBlocker(repo: string): Promise<string | undefined> {
  const shallow = await git(repo, ["rev-parse", "--is-shallow-repository"]).catch(() => "");
  if (shallow.trim() !== "true") return undefined;
  return (
    "The repo is a shallow clone, whose cut-off history cannot go into a sandbox. " +
    'Fetch the rest with git fetch --unshallow, or set "sandbox": "none" in .board/config.json, then restart the daemon.'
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
  for (const { key, value: command } of parseConfigList(stdout)) {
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
  return safety.noHooks ? [...NO_PROGRAMS] : [];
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
export async function isClean(cwd: string, safety: MergeSafetyOptions = {}): Promise<boolean> {
  return (await git(cwd, [...safetyConfig(safety), "status", "--porcelain", "--untracked-files=no"])).trim() === "";
}

/**
 * Worktree of a run: `<dir>/<repo>-run-<id>`. dir defaults to the repo's parent directory;
 * the repo name stays in the folder name, so one directory can hold runs of several repos.
 */
export function worktreePathFor(repo: string, runId: string, dir?: string): string {
  return join(dir ?? dirname(repo), `${basename(repo)}-run-${runId}`);
}

/** Make the branch of a run in a box: no checkout, and no hook of the person */
export async function createRunBranch(repo: string, branch: string, base: string): Promise<void> {
  await git(repo, [...NO_PROGRAMS, "branch", "--no-track", branch, `refs/heads/${base}`]);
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
 * Commit all changes; false if there was nothing to commit. For a sandboxed run the commit is made in
 * its box, and the run's new commits are taken out of it.
 */
export async function commitAll(target: Worktree, message: string): Promise<boolean> {
  const t = asTarget(target);
  // a merge in progress (e.g. the update stopped at conflicts) is left alone: adding everything
  // would commit the conflict markers as a resolved merge; the stage resolving it commits it
  let committed = false;
  if (!(await mergeInProgress(t))) {
    if (t.sandboxed) await backToBranch(t);
    await gitInFiles(t, ["add", "-A"]);
    committed = (await gitInFiles(t, ["diff", "--cached", "--name-only"])).trim() !== "";
    if (committed) await gitInFiles(t, [...NO_HOOKS, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "commit", "-q", "-m", message]);
  }
  // also without a commit of its own: the run may have committed something itself
  if (t.sandboxed) await takeCommits(requireSandbox(t), t.repo, t.branch, t);
  return committed;
}

/** Is a merge in progress in the run's files (MERGE_HEAD exists)? */
export async function mergeInProgress(target: Worktree): Promise<boolean> {
  return gitInFiles(asTarget(target), ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(() => true, () => false);
}

/** mergeInProgress synchronously, in a worktree on the host (for checks the board makes before acting) */
export function mergeInProgressSync(worktree: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/** Abort a merge in progress (a failed update): in the sandbox for a sandboxed run, else in the worktree */
export async function abortMerge(target: Worktree): Promise<void> {
  await gitInFiles(asTarget(target), ["merge", "--abort"]);
}

/**
 * Is there something in the run's box that is not on its branch: changes, new files, a merge in
 * progress, or another branch checked out? Changes inside a nested repo do not count, since no
 * commit takes them.
 */
export async function hasOpenChanges(target: GitTarget): Promise<boolean> {
  // without the lock that status may take, which a git command of the run would stumble over
  const args = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--ignore-submodules=dirty"];
  const status = (await gitInSandbox(requireSandbox(target), args)).trimEnd().split("\n");
  return !status.includes(`# branch.head ${target.branch}`) || status.some((line) => !line.startsWith("# ")) || (await mergeInProgress(target));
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
 * run, only what is committed on its branch.
 */
export async function diffStat(target: Worktree, base: string): Promise<DiffStat> {
  const t = asTarget(target);
  if (t.sandboxed) {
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
 * The changes of the worktree against the base branch, their --stat first (for a sandboxed run, what is
 * committed on its branch). To read, or with forApply as a patch that git apply takes (a changed binary file is in it in full, which nobody wants to read).
 */
export async function diffText(target: Worktree, base: string, forApply = false): Promise<string> {
  const t = asTarget(target);
  if (t.sandboxed) {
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
export async function untrackedCollisions(repo: string, base: string, branch: string, safety: MergeSafetyOptions = {}): Promise<string[]> {
  const untracked = new Set(lines(await git(repo, [...safetyConfig(safety), "ls-files", "--others", "--exclude-standard"])));
  if (untracked.size === 0) return [];
  const added = lines(
    await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=A", ...(safety.sandboxed ? ["--no-textconv", "--no-ext-diff"] : []), base, branch]),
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
  if (!(await isClean(repo, safety))) throw new GitError("The repo has uncommitted changes to tracked files; please commit or stash them first");
  const collisions = await untrackedCollisions(repo, base, branch, safety);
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
  return (await gitInFiles(asTarget(target), ["rev-parse", "HEAD"])).trim();
}

/**
 * Set an annotated tag on HEAD (does not overwrite); returns the commit. For a sandboxed run the
 * tag is created on the host, in the main repo, for a commit of its run branch.
 */
export async function tagHead(target: Worktree, name: string, message: string): Promise<string> {
  const t = asTarget(target);
  if (t.sandboxed) {
    const commit = (await git(t.repo, ["rev-parse", `refs/heads/${t.branch}^{commit}`])).trim();
    await git(t.repo, [...NO_PROGRAMS, "-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost", "tag", "-a", name, "-m", message, commit]);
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
