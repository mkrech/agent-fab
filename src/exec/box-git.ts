// Git in and out of a run's box, the sandbox that keeps the run's files itself (BoxProvider). Nothing
// is shared with the host: the run's branch and its base go in as a bundle, and new commits come out
// as a pack, which has no refs. What comes out was made by the run, so the host takes objects only,
// checked by git, and writes nothing but refs/heads/run/<id> and contents of LFS files, which their
// SHA-256 names.

import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GitError, NO_PROGRAMS, SANDBOX_GIT, commitOf, git, gitInSandbox, gitInSandboxTry, gitWithInput } from "./git-run.ts";
import { configureBoxDrivers } from "./git-drivers.ts";
import { sandboxGitConfig } from "./sandbox-env.ts";
import type { Sandbox, SandboxProcess, SandboxRun } from "./sandbox.ts";

/** The largest pack the host takes from a box, so that a run cannot fill its disk */
const MAX_PACK = 2 * 1024 ** 3;

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** git-lfs takes only a smaller blob for a pointer */
const MAX_POINTER = 1024;

/** The content of new LFS files, as their pointer names it: files with the same content share it */
export interface LfsContent {
  oid: string;
  size: bigint;
  files: string[];
}

/** New LFS files whose content did not come out of the box, and why */
export interface LfsProblem {
  files: string[];
  reason: string;
}

const hostGit = (repo: string, args: string[], env?: NodeJS.ProcessEnv) => git(repo, [...NO_PROGRAMS, ...args], env);

/** Does the host have `commit`, and is it `of` or a commit before it? */
async function isBefore(repo: string, commit: string, of: string): Promise<boolean> {
  return hostGit(repo, ["merge-base", "--is-ancestor", commit, of]).then(() => true, () => false);
}

/** A ref in the box; undefined when it has none. The box may answer anything */
async function refInBox(sandbox: Sandbox, ref: string): Promise<string | undefined> {
  const result = await gitInSandboxTry(sandbox, ["rev-parse", "-q", "--verify", ref]);
  return result.code === 0 && COMMIT_ID.test(result.stdout.trim()) ? result.stdout.trim() : undefined;
}

/** A person may have committed on the run's branch in the host's repo: moving it to what the box has would lose that */
async function requireInBox(sandbox: Sandbox, ref: string, commit: string): Promise<void> {
  if ((await gitInSandboxTry(sandbox, ["cat-file", "-e", `${commit}^{commit}`])).code === 0) return;
  throw new GitError(
    `${ref} on the host is at ${commit}, which the run's box does not have: somebody committed there. ` +
      "Keep that commit on another branch and set this one back (git reflog names where it was); then the run can go on in its box",
  );
}

async function withBundleFile<T>(use: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agent-fab-bundle-"));
  try {
    return await use(join(dir, "run.bundle"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Puts a file of the host into the box and returns its path there; the next one may take its place */
export type SendFile = (file: string) => Promise<string>;

/** Send refs of the host into the box; `known`: a commit the box has, so only what came after it goes in */
async function sendRefs(sandbox: Sandbox, repo: string, refs: string[], known: string | undefined, send: SendFile, refspecs: string[]): Promise<void> {
  await withBundleFile(async (file) => {
    await hostGit(repo, ["bundle", "create", "-q", file, ...refs, ...(known ? [`^${known}`] : [])]);
    await gitInSandbox(sandbox, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-head-ok", await send(file), ...refspecs]);
  });
}

/**
 * Bring the run's branch and its base into the box, whose working directory is empty the first time.
 * Later only the base's new commits go in; the run's branch and files stay as they are.
 */
export async function bringIn(sandbox: Sandbox, run: Pick<SandboxRun, "repo" | "branch" | "base" | "gitOnly">, send: SendFile): Promise<void> {
  const { repo } = run;
  const branch = `refs/heads/${run.branch}`;
  const baseRef = `refs/heads/${run.base}`;
  const [base, start] = await Promise.all([commitOf(repo, baseRef), commitOf(repo, branch)]);
  if (!start) throw new GitError(`${branch} does not exist on the host (any more)`);
  // the base too: an update merges its files and attributes into the run's
  const commits = base && base !== start ? [start, base] : [start];
  if (!(await refInBox(sandbox, branch))) {
    const format = (await hostGit(repo, ["rev-parse", "--show-object-format"])).trim();
    await gitInSandbox(sandbox, ["init", "-q", `--object-format=${format}`]);
    await configureBoxDrivers(sandbox, repo, commits); // before the checkout, which runs the filters
    await sendRefs(sandbox, repo, base ? [branch, baseRef] : [branch], undefined, send, base ? [branch, `+${baseRef}:${baseRef}`] : [branch]);
    // the branch comes last, once all files are there: an opening that was interrupted starts over
    await gitInSandbox(sandbox, ["checkout", "-q", "-f", "--no-track", "-B", run.branch, start, "--"]);
    return;
  }
  await requireInBox(sandbox, branch, start); // now, not only when the run has worked
  // git alone goes on with the drivers the run worked with: finished work can always be committed
  if (!run.gitOnly) await configureBoxDrivers(sandbox, repo, commits, { kept: true });
  if (!base) return; // e.g. the branch of a pass that was deleted; what needs the base says so
  const there = await refInBox(sandbox, baseRef);
  if (there === base) return;
  if (!there || !(await isBefore(repo, base, there))) {
    // the run may have moved its base: only a commit the host knows makes the bundle smaller
    const known = there && (await commitOf(repo, there)) ? there : undefined;
    await sendRefs(sandbox, repo, [baseRef], known, send, [baseRef]);
  }
  await gitInSandbox(sandbox, ["update-ref", baseRef, base]);
}

/** Write what a process of the box prints into a file of the host, but no more than `limit` bytes; returns how it ended */
async function saveOutput(
  proc: SandboxProcess,
  file: string,
  limit: number,
  tooLarge: string,
  onChunk?: (chunk: Buffer) => void,
): Promise<{ code: number | null; failed?: string; size: number }> {
  let stderr = "";
  proc.stderr.on("data", (chunk: Buffer | string) => {
    stderr = (stderr + String(chunk)).slice(-2000);
  });
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > limit) return done(new GitError(tooLarge));
      onChunk?.(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(proc.stdout, meter, createWriteStream(file, { flush: true }));
  } catch (err) {
    await proc.stop();
    throw err;
  }
  const { code, error } = await proc.exit;
  return { code, size, ...(code !== 0 || error ? { failed: stderr.trim() || error?.message || `exit ${code}` } : {}) };
}

/** The commit `tip` of the box and what comes with it after `known`, as a pack in a file of the host */
async function receivePack(sandbox: Sandbox, tip: string, known: string, file: string): Promise<void> {
  // not a bundle: its pack may leave out what the host has, so it could not show that the box has `tip`
  const args = ["pack-objects", "-q", "--revs", "--stdout", "--delta-base-offset"];
  const proc = sandbox.spawn("git", [...SANDBOX_GIT, ...args], { env: sandboxGitConfig() });
  proc.stdin!.on("error", () => {}); // it ended before it read everything; its exit says why
  proc.stdin!.end(`${tip}\n^${known}\n`);
  const { failed } = await saveOutput(proc, file, MAX_PACK, `the new commits in the box are larger than ${MAX_PACK / 1024 ** 3} GB`);
  if (failed) throw new GitError(`commit ${tip} could not leave the box: ${failed}`);
}

/**
 * Bring `tip` from the box into the host's repo, as git itself does for a push: the pack waits in a
 * folder of its own beside the host's objects, and moves to them only when every check passed. A
 * folder that stays after a crash is removed by git's own clean-up, which knows the name tmp_objdir-….
 */
async function receiveCommit(sandbox: Sandbox, repo: string, tip: string, known: string): Promise<void> {
  const objects = resolve(repo, (await hostGit(repo, ["rev-parse", "--git-path", "objects"])).trim());
  const waiting = mkdtempSync(join(objects, "tmp_objdir-agent-fab-"));
  try {
    const received = join(waiting, "pack", "received");
    mkdirSync(dirname(received));
    await receivePack(sandbox, tip, known, `${received}.pack`);
    // the quotes: a path may have a colon, which separates the entries
    const withHost = { ...process.env, GIT_OBJECT_DIRECTORY: waiting, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
    const alone = { ...withHost, GIT_ALTERNATE_OBJECT_DIRECTORIES: "" };
    // --strict is what fetch.fsckObjects uses: git checks each object, and that what it names exists
    const name = (await hostGit(repo, ["index-pack", "--strict", `${received}.pack`], withHost)).trim();
    // the pack itself must hold the commit: that the host has one the box names is not enough
    const type = await hostGit(repo, ["cat-file", "-t", tip], alone).catch(() => "");
    if (type.trim() !== "commit") throw new GitError(`the box did not send ${tip} as a commit`);
    await hostGit(repo, ["rev-list", "--objects", "--quiet", tip, "--not", "--all"], withHost);
    chmodSync(`${received}.pack`, statSync(`${received}.idx`).mode); // as git made the index: read-only, shared as the repo is
    mkdirSync(join(objects, "pack"), { recursive: true });
    // the index last: with it git sees the pack
    for (const end of ["pack", "rev", "idx"]) {
      if (existsSync(`${received}.${end}`)) renameSync(`${received}.${end}`, join(objects, "pack", `pack-${name}.${end}`));
    }
  } finally {
    rmSync(waiting, { recursive: true, force: true });
  }
}

/** What git-lfs takes for a pointer; it writes the lines in this order */
const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n(?:ext-[^\n]*\n)*oid sha256:([0-9a-f]{64})\r?\nsize (\d+)$/;

/** The blobs of these commits (as for git rev-list) that are small enough for a pointer */
async function smallBlobs(repo: string, commits: readonly string[]): Promise<string[]> {
  const filters = ["--filter=object:type=blob", `--filter=blob:limit=${MAX_POINTER}`, "--filter-provided-objects"];
  const listed = await gitWithInput(repo, [...NO_PROGRAMS, "rev-list", "--objects", "--no-object-names", ...filters, "--stdin"], `${commits.join("\n")}\n`);
  return listed.toString().split("\n").filter(Boolean);
}

/** Those of the blobs that are LFS pointers, with the content they name */
async function pointersAmong(repo: string, blobs: readonly string[]): Promise<Map<string, Omit<LfsContent, "files">>> {
  const pointers = new Map<string, Omit<LfsContent, "files">>();
  const atOnce = 10_000; // so that the output stays small, however many blobs a run made
  for (let i = 0; i < blobs.length; i += atOnce) {
    const output = await gitWithInput(repo, [...NO_PROGRAMS, "cat-file", "--batch"], `${blobs.slice(i, i + atOnce).join("\n")}\n`);
    for (let at = 0; at < output.length; ) {
      const start = output.indexOf("\n", at) + 1;
      const [blob, , size] = output.toString("utf8", at, start - 1).split(" ");
      if (!size) throw new GitError(`git cat-file --batch: ${blob} is missing`);
      const end = start + Number(size);
      const match = POINTER.exec(output.toString("utf8", start, end).trim());
      if (match) pointers.set(blob!, { oid: match[1]!, size: BigInt(match[2]!) });
      at = end + 1;
    }
  }
  return pointers;
}

/** The files that have one of these blobs in the commits; none when git's list is too long */
async function filesOf(repo: string, commits: readonly string[], blobs: { has(blob: string): boolean }): Promise<Map<string, Set<string>>> {
  // a person's log.showSignature would start gpg for a commit of the box
  const args = ["log", "--no-show-signature", "--format=", "--raw", "-z", "--no-abbrev", "--no-renames", "--root", "--diff-merges=first-parent"];
  const listed = await hostGit(repo, [...args, ...commits, "--"]).catch(() => "");
  const files = new Map<string, Set<string>>();
  const parts = listed.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const blob = parts[i]!.split(" ")[3];
    if (!blob || !blobs.has(blob)) continue;
    if (!files.has(blob)) files.set(blob, new Set());
    files.get(blob)!.add(parts[i + 1]!);
  }
  return files;
}

/** Where the host's git-lfs keeps the contents for this repo */
async function lfsStore(repo: string): Promise<string> {
  const gitDir = resolve(repo, (await hostGit(repo, ["rev-parse", "--git-common-dir"])).trim());
  const storage = (await hostGit(repo, ["config", "--get", "lfs.storage"]).catch(() => "")).trim();
  return resolve(gitDir, storage || "lfs");
}

/** A content's path below the folder of an LFS store, on the host as in the box */
const objectPath = (oid: string) => join("objects", oid.slice(0, 2), oid.slice(2, 4), oid);

/**
 * The contents of LFS files the host does not have, of those new in `ref` since the branch `base` (and
 * since the commit `known`), also of commits in between: a later push needs them, too.
 */
export async function missingLfs(repo: string, ref: string, base: string | undefined, known?: string): Promise<LfsContent[]> {
  const [tip, baseCommit] = await Promise.all([commitOf(repo, ref), base ? commitOf(repo, `refs/heads/${base}`) : undefined]);
  const before = [baseCommit, known].filter((commit) => commit !== undefined);
  if (!tip || before.length === 0) return []; // nothing can be merged then; the merge says so
  const commits = [tip, ...before.map((commit) => `^${commit}`)];
  const pointers = await pointersAmong(repo, await smallBlobs(repo, commits));
  if (pointers.size === 0) return [];
  const store = await lfsStore(repo);
  for (const [blob, { oid, size }] of pointers) {
    if (statSync(join(store, objectPath(oid)), { bigint: true, throwIfNoEntry: false })?.size === size) pointers.delete(blob);
  }
  if (pointers.size === 0) return [];
  // for rev-list a pointer is new, too, when a revert brings it back from further down the base's history
  for (const blob of await smallBlobs(repo, before)) pointers.delete(blob);

  const files = await filesOf(repo, commits, pointers);
  const contents = new Map<string, LfsContent>();
  for (const [blob, { oid, size }] of pointers) {
    const same = contents.get(`${oid} ${size}`);
    const names = [...(same?.files ?? []), ...(files.get(blob) ?? [])];
    contents.set(`${oid} ${size}`, { oid, size, files: [...new Set(names)].sort() });
  }
  return [...contents.values()].map((content) => (content.files.length > 0 ? content : { ...content, files: [`the LFS file with SHA-256 ${content.oid}`] }));
}

const NO_FILE = 3;
/** Prints a file, or ends with NO_FILE; a pipe the run put there would never end */
const PRINT_FILE = `[ -f "$1" ] || exit ${NO_FILE}; exec cat "$1"`;

/** Bring one content from the box into the host's LFS store, by way of a file in `waiting`; throws why it did not come */
async function receiveLfs(sandbox: Sandbox, store: string, waiting: string, { oid, size }: LfsContent): Promise<void> {
  const disk = statfsSync(waiting, { bigint: true });
  const free = disk.bavail * disk.bsize;
  if (size >= free) throw new GitError(`its content has ${size} bytes, and the host's disk has only ${free} bytes free`);
  const received = join(waiting, oid);
  const hash = createHash("sha256");
  const proc = sandbox.spawn("/bin/sh", ["-c", PRINT_FILE, "sh", join(sandbox.cwd, ".git", "lfs", objectPath(oid))], { stdin: "none" });
  const { code, failed, size: came } = await saveOutput(proc, received, Number(size), `its content in the box is larger than the ${size} bytes in the pointer`, (chunk) => hash.update(chunk));
  if (code === NO_FILE) throw new GitError("its content is missing in the box");
  if (failed) throw new GitError(`its content could not leave the box: ${failed}`);
  if (BigInt(came) !== size) throw new GitError(`its content in the box has ${came} bytes, not the ${size} bytes in the pointer`);
  if (hash.digest("hex") !== oid) throw new GitError("its content in the box does not have the SHA-256 in the pointer");
  const stored = join(store, objectPath(oid));
  mkdirSync(dirname(stored), { recursive: true });
  renameSync(received, stored);
}

/**
 * Bring these contents from the box's LFS folder into the host's, and return those that did not come.
 * The box is not trusted, but a content is what its name says: size and SHA-256 must be the pointer's.
 */
export async function takeLfs(sandbox: Sandbox, repo: string, contents: readonly LfsContent[]): Promise<LfsProblem[]> {
  if (contents.length === 0) return [];
  // git-lfs's own folder for such files: on the disk of its store, so that a checked one only moves
  const store = await lfsStore(repo);
  mkdirSync(join(store, "tmp"), { recursive: true });
  const waiting = mkdtempSync(join(store, "tmp", "agent-fab-"));
  const problems: LfsProblem[] = [];
  try {
    for (const content of contents) {
      await receiveLfs(sandbox, store, waiting, content).catch((err: Error) => {
        problems.push({ files: content.files, reason: err.message });
        rmSync(join(waiting, content.oid), { force: true }); // now: the next one needs the room
      });
    }
  } finally {
    rmSync(waiting, { recursive: true, force: true });
  }
  return problems;
}

/** The files and reasons for a message, which stays readable when a run has very many */
export function describeLfs(problems: readonly LfsProblem[]): string {
  const some = (list: string[]) => (list.length > 20 ? [...list.slice(0, 20), `${list.length - 20} more`] : list);
  return some(problems.map(({ files, reason }) => `${some(files).join(", ")} (${reason})`)).join("; ");
}

/** What takes commits out of a box now, by repo and branch: one after the other, since each moves the branch */
const taking = new Map<string, Promise<unknown>>();

export interface TakeCommitsOptions {
  /** The branch the run started from: LFS pointers in it are not new */
  baseBranch?: string;
  /** Told which new LFS files came without their content */
  log?: (message: string) => void;
}

/**
 * Take the run's new commits out of its box: afterwards `branch` (run/<id>) on the host is where the
 * box has it. True if it moved. The box is not trusted: whatever it answers, no other ref, config or
 * file of the repo changes, and the branch moves only to a commit that came in a pack git checked,
 * or back to one it had before. The content of new LFS files comes with them, into the LFS store; a
 * merge looks again whether all of it is there (missingLfs).
 */
export async function takeCommits(sandbox: Sandbox, repo: string, branch: string, options: TakeCommitsOptions = {}): Promise<boolean> {
  const key = `${repo}\0${branch}`;
  const mine = (taking.get(key) ?? Promise.resolve()).catch(() => {}).then(() => takeNow(sandbox, repo, `refs/heads/${branch}`, options));
  taking.set(key, mine);
  try {
    return await mine;
  } finally {
    if (taking.get(key) === mine) taking.delete(key);
  }
}

async function takeNow(sandbox: Sandbox, repo: string, ref: string, { baseBranch, log }: TakeCommitsOptions): Promise<boolean> {
  const known = await commitOf(repo, ref);
  if (!known) throw new GitError(`${ref} does not exist on the host (any more)`);
  const tip = await refInBox(sandbox, ref);
  if (!tip) throw new GitError(`the box names no commit for ${ref}`);
  if (tip === known) return false;
  await requireInBox(sandbox, ref, known);
  if (!(await isBefore(repo, tip, known))) await receiveCommit(sandbox, repo, tip, known);
  // the only ref that is ever written, and only while nobody else moved or deleted it
  await hostGit(repo, ["update-ref", "--no-deref", "-m", "agent-fab: from the run's box", ref, tip, known]);
  try {
    const problems = await takeLfs(sandbox, repo, await missingLfs(repo, tip, baseBranch, known));
    if (problems.length > 0) log?.(`The content of new LFS files did not come out of the box: ${describeLfs(problems)}`);
  } catch (err) {
    log?.(`The content of new LFS files could not be taken out of the box: ${(err as Error).message}`);
  }
  return true;
}
