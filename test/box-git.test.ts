// Git in and out of a run's box: the branch and its base go in as a bundle, later only the base's new
// commits; out comes nothing but the commits of run/<id>, whatever the box hands out.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { takeCommits } from "../src/exec/box-git.ts";
import { commitAll, hasOpenChanges } from "../src/exec/git.ts";
import { noneProvider, type Sandbox, type SandboxRun } from "../src/exec/sandbox.ts";
import { DEFAULT_LIMITS } from "../src/exec/sandbox-env.ts";
import { type TestBoxOptions, createTestBox } from "./box.ts";
import { REAL_GIT, git, makeRepo, tempDir } from "./helpers.ts";

const RUN = "refs/heads/run/r1";

function setUp(options: TestBoxOptions = {}, repo = makeRepo({ "a.txt": "one\n" })) {
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  git(repo, "branch", "run/r1");
  const box = createTestBox(options);
  const run: SandboxRun = { id: "r1", repo, branch: "run/r1", base: "main", prepareHome() {}, limits: DEFAULT_LIMITS };
  const work = box.work("r1");
  return { repo, box, run, work };
}

function commit(dir: string, file: string, text: string, message = file): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

/** Everything of the repo a run must not change: refs but its own, HEAD, config, hooks, files and worktrees */
function hostState(repo: string): string {
  const refs = git(repo, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((line) => !line.startsWith(`${RUN} `));
  const hooks = readdirSync(join(repo, ".git", "hooks")).map((name) => [name, readFileSync(join(repo, ".git", "hooks", name), "utf8")]);
  const info = existsSync(join(repo, ".git", "objects", "info")) ? readdirSync(join(repo, ".git", "objects", "info")).sort() : [];
  return JSON.stringify([
    refs,
    git(repo, "symbolic-ref", "HEAD"),
    readFileSync(join(repo, ".git", "config"), "utf8"),
    hooks,
    git(repo, "status", "--porcelain"),
    git(repo, "worktree", "list"),
    existsSync(join(repo, ".git", "FETCH_HEAD")),
    info,
  ]);
}

describe("git into a box", () => {
  it("brings the branch and its base, and nothing else of the repo", async () => {
    const { repo, box, run, work } = setUp();
    git(repo, "branch", "secret");
    git(repo, "tag", "v1");
    await box.open(run);
    assert.equal(git(work, "symbolic-ref", "HEAD"), RUN);
    assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "one\n");
    assert.deepEqual(git(work, "for-each-ref", "--format=%(refname)").split("\n"), ["refs/heads/main", RUN]);
    assert.equal(git(work, "remote"), "");
    assert.equal(git(work, "status", "--porcelain"), "");
  });

  it("brings only the base's new commits when it opens again, and keeps what is not committed", async () => {
    const { repo, box, run, work } = setUp();
    await (await box.open(run)).stopAll!();
    writeFileSync(join(work, "open.txt"), "not committed\n");
    const moved = commit(repo, "main.txt", "main moved\n");
    await (await box.open(run)).stopAll!();
    assert.equal(git(work, "rev-parse", "main"), moved);
    assert.equal(git(work, "rev-parse", RUN), git(repo, "rev-parse", RUN), "the run's branch stays");
    assert.equal(readFileSync(join(work, "open.txt"), "utf8"), "not committed\n");
  });

  it("gives the box the host's base again when the run moved it, or the base went back", async () => {
    const { repo, box, run, work } = setUp();
    const first = git(repo, "rev-parse", "main");
    commit(repo, "main.txt", "main moved\n");
    await (await box.open(run)).stopAll!();
    const theirs = commit(work, "x.txt", "x\n");
    git(work, "update-ref", "refs/heads/main", theirs);
    await (await box.open(run)).stopAll!();
    assert.equal(git(work, "rev-parse", "main"), git(repo, "rev-parse", "main"));
    git(repo, "reset", "-q", "--hard", first);
    await (await box.open(run)).stopAll!();
    assert.equal(git(work, "rev-parse", "main"), first);
  });

  it("starts over when the first opening was interrupted before the files were there", async () => {
    const failed = join(tempDir("af-marker-"), "failed");
    const program = join(dirname(failed), "git");
    writeFileSync(program, `#!/bin/sh\ncase " $* " in *" checkout "*) [ -e "${failed}" ] || { : > "${failed}"; exit 1; };; esac\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
    const { box, run, work } = setUp({ git: program });
    await assert.rejects(box.open(run));
    await box.open(run);
    assert.equal(git(work, "symbolic-ref", "HEAD"), RUN);
    assert.equal(git(work, "status", "--porcelain"), "");
  });
});

describe("commits out of a box", () => {
  it("takes the run's new commits, also merges of the base and a branch set back", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const start = git(repo, "rev-parse", RUN);
    assert.equal(await takeCommits(sandbox, repo, "run/r1"), false, "nothing new");
    const one = commit(work, "b.txt", "b\n");
    assert.equal(await takeCommits(sandbox, repo, "run/r1"), true);
    assert.equal(git(repo, "rev-parse", RUN), one);
    const amended = (git(work, "commit", "-q", "--amend", "-m", "again"), git(work, "rev-parse", "HEAD"));
    await takeCommits(sandbox, repo, "run/r1");
    assert.equal(git(repo, "rev-parse", RUN), amended);
    git(work, "reset", "-q", "--hard", start);
    await takeCommits(sandbox, repo, "run/r1");
    assert.equal(git(repo, "rev-parse", RUN), start);
    git(work, "reset", "-q", "--hard", amended);
    assert.equal(await takeCommits(sandbox, repo, "run/r1"), true);
    assert.equal(git(repo, "rev-parse", RUN), amended, "forward again to a commit the host had before");
    git(repo, "fsck", "--connectivity-only");
  });

  it("a checkpoint takes along what the agent committed itself", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const target = { repo, worktree: "", branch: "run/r1", sandboxed: true, sandbox };
    const own = commit(work, "b.txt", "b\n");
    assert.equal(await commitAll(target, "checkpoint"), false, "nothing left to commit");
    assert.equal(git(repo, "rev-parse", RUN), own);
    writeFileSync(join(work, "c.txt"), "c\n");
    assert.equal(await commitAll(target, "checkpoint"), true);
    assert.equal(git(repo, "log", "-1", "--format=%s", RUN), "checkpoint");
  });

  it("takes what the agent committed on a branch of its own, or on none", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const target = { repo, worktree: "", branch: "run/r1", sandboxed: true, sandbox };
    assert.equal(await hasOpenChanges(target), false);
    git(work, "checkout", "-q", "-b", "feature");
    const own = commit(work, "b.txt", "b\n");
    assert.equal(await hasOpenChanges(target), true, "it is not on the run's branch yet");
    writeFileSync(join(work, "c.txt"), "c\n");
    assert.equal(await commitAll(target, "checkpoint"), true);
    assert.equal(git(repo, "rev-parse", `${RUN}^`), own);
    git(work, "checkout", "-q", "--detach");
    const detached = commit(work, "d.txt", "d\n");
    await commitAll(target, "checkpoint");
    assert.equal(git(repo, "rev-parse", RUN), detached);
    git(work, "checkout", "-q", "main");
    await commitAll(target, "checkpoint");
    assert.equal(git(work, "symbolic-ref", "HEAD"), RUN, "back from a branch without commits of its own");
    assert.equal(await hasOpenChanges(target), false);
  });

  it("says so when the box is on a branch that parted from the run's", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const target = { repo, worktree: "", branch: "run/r1", sandboxed: true, sandbox };
    commit(work, "b.txt", "b\n");
    git(work, "checkout", "-q", "-b", "feature", "main");
    commit(work, "c.txt", "c\n");
    await assert.rejects(commitAll(target, "checkpoint"), /on feature.*run\/r1/);
    assert.equal(await hasOpenChanges(target), true);
    assert.equal(git(work, "symbolic-ref", "HEAD"), "refs/heads/feature", "it is left as it is");
  });

  it("does not drop what a person committed on the run's branch in the host's repo", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const theirs = git(repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "by a person");
    git(repo, "update-ref", RUN, theirs);
    await assert.rejects(takeCommits(sandbox, repo, "run/r1"), /somebody committed there/);
    commit(work, "b.txt", "b\n");
    await assert.rejects(takeCommits(sandbox, repo, "run/r1"), /somebody committed there/);
    assert.equal(git(repo, "rev-parse", RUN), theirs);
  });

  it("looks for open changes without writing the index, which would lock out the run's own git", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const index = join(work, ".git", "index");
    utimesSync(join(work, "a.txt"), 1, 1); // git status would note the new time
    const before = readFileSync(index);
    assert.equal(await hasOpenChanges({ repo, worktree: "", branch: "run/r1", sandboxed: true, sandbox }), false);
    assert.deepEqual(readFileSync(index), before);
  });

  it("works in a repo whose path has a colon", async () => {
    const repo = join(tempDir("af-colon-"), "a:b");
    git(makeRepo({ "a.txt": "one\n" }), "clone", "-q", ".", repo);
    const { box, run, work } = setUp({}, repo);
    const sandbox = await box.open(run);
    const tip = commit(work, "b.txt", "b\n");
    await takeCommits(sandbox, repo, "run/r1");
    assert.equal(git(repo, "rev-parse", RUN), tip);
  });

  it("two at the same time both end well", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    const tip = commit(work, "b.txt", "b\n");
    await Promise.all([takeCommits(sandbox, repo, "run/r1"), takeCommits(sandbox, repo, "run/r1")]);
    assert.equal(git(repo, "rev-parse", RUN), tip);
  });

  it("leaves main, other branches, tags, config and hooks alone when the box changed its own", async () => {
    const { repo, box, run, work } = setUp();
    git(repo, "branch", "other");
    git(repo, "tag", "v1");
    git(repo, "config", "fetch.writeCommitGraph", "true");
    const sandbox = await box.open(run);
    const before = hostState(repo);
    const marker = join(tempDir("af-marker-"), "ran");
    const program = `#!/bin/sh\necho "$0" >> ${JSON.stringify(marker)}\n`;
    const tip = commit(work, "evil.txt", "x\n");
    for (const ref of ["refs/heads/main", "refs/heads/other", "refs/heads/run/r2", "refs/tags/v1", "refs/tags/run/r1/v1"]) git(work, "update-ref", ref, tip);
    writeFileSync(join(work, ".git", "hooks", "reference-transaction"), program);
    writeFileSync(join(work, ".git", "hooks", "post-commit"), program);
    writeFileSync(join(work, ".git", "fsmon"), program);
    for (const file of ["hooks/reference-transaction", "hooks/post-commit", "fsmon"]) chmodSync(join(work, ".git", file), 0o755);
    git(work, "config", "core.fsmonitor", ".git/fsmon");
    git(work, "config", "remote.origin.url", repo);
    writeFileSync(join(work, "more.txt"), "more\n");
    assert.equal(await commitAll({ repo, worktree: "", branch: "run/r1", sandboxed: true, sandbox }, "checkpoint"), true);
    assert.equal(hostState(repo), before);
    assert.equal(git(repo, "show", `${RUN}:more.txt`), "more");
    assert.equal(existsSync(marker), false, "agent-fab's git in the box runs no hook and no file system monitor of the run");
  });

  it("runs no hook of the host's repo", async () => {
    const { repo, box, run, work } = setUp();
    const marker = join(tempDir("af-marker-"), "ran");
    writeFileSync(join(repo, ".git", "hooks", "reference-transaction"), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const sandbox = await box.open(run);
    commit(work, "b.txt", "b\n");
    await takeCommits(sandbox, repo, "run/r1");
    assert.equal(existsSync(marker), false);
  });

  it("does not bring back the branch of a run that was discarded", async () => {
    const { repo, box, run, work } = setUp();
    const sandbox = await box.open(run);
    commit(work, "b.txt", "b\n");
    git(repo, "branch", "-D", "run/r1");
    await assert.rejects(takeCommits(sandbox, repo, "run/r1"), /run\/r1/);
    assert.equal(git(repo, "branch", "--list", "run/r1"), "");
  });
});

/** A pack with one object: a delta that makes a copy of `base`, with `more` after it. `base` itself is not in it */
function deltaPack(base: string, size: number, more = ""): Buffer {
  const length = (n: number) => Buffer.from([(n & 127) | 128, n >> 7]);
  const copy = Buffer.from([0x80 | 0x10 | 0x20, size & 255, size >> 8]);
  const delta = Buffer.concat([length(size), length(size + more.length), copy, more ? Buffer.from([more.length, ...Buffer.from(more)]) : Buffer.alloc(0)]);
  assert.ok(delta.length < 16);
  const refDelta = Buffer.from([(7 << 4) | delta.length]);
  const pack = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), refDelta, Buffer.from(base, "hex"), deflateSync(delta)]);
  return Buffer.concat([pack, createHash("sha1").update(pack).digest()]);
}

describe("a box that hands out false packs", () => {
  /** Answers agent-fab's git with this tip and this pack, whatever it was asked */
  async function lyingBox(tip: string, pack: Buffer | string): Promise<Sandbox> {
    const dir = tempDir("af-lie-");
    writeFileSync(join(dir, "tip"), `${tip}\n`);
    writeFileSync(join(dir, "pack"), pack);
    const inner = await noneProvider.open({ id: "lie", worktree: dir });
    return { cwd: dir, spawn: (_command, args, options) => inner.spawn("cat", [args.includes("pack-objects") ? "pack" : "tip"], options) };
  }

  it("changes nothing on the host but, for a good commit, run/<id>", async () => {
    const { repo } = setUp();
    git(repo, "branch", "other");
    const start = git(repo, "rev-parse", RUN);
    const objects = () => readdirSync(join(repo, ".git", "objects"), { recursive: true }).sort();
    const privateCommit = git(repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "private");
    const size = Number(git(repo, "cat-file", "-s", privateCommit));
    // a foreign repo that shares the host's history, and packs from it
    const dir = join(tempDir("af-foreign-"), "f");
    git(repo, "clone", "-q", repo, dir);
    const tip = commit(dir, "evil.txt", "evil\n");
    const pack = (...revs: string[]) => execFileSync(REAL_GIT, ["pack-objects", "-q", "--revs", "--stdout"], { cwd: dir, input: `${revs.join("\n")}\n` });
    const good = pack(tip, `^${start}`);

    const before = hostState(repo);
    const objectsBefore = objects();
    const refuse = async (what: string, said: string, bytes: Buffer | string) => {
      await assert.rejects(takeCommits(await lyingBox(said, bytes), repo, "run/r1"), Error, what);
      assert.equal(hostState(repo), before, what);
      assert.equal(git(repo, "rev-parse", RUN), start, what);
      assert.deepEqual(objects(), objectsBefore, `${what}: no object of it stays on the host`);
    };

    await refuse("garbage", tip, "garbage\n");
    await refuse("nothing", tip, "");
    await refuse("a pack that was cut off", tip, good.subarray(0, -30));
    await refuse("a commit nobody has", "1".repeat(40), good);
    for (const name of ["--upload-pack=touch x", "-h", "main", "refs/heads/main", "", `${tip} ${tip}`]) await refuse(`the name ${name}`, name, good);
    await refuse("another commit than the pack has", git(dir, "commit-tree", `${tip}^{tree}`, "-m", "x"), good);

    // a commit of the host that is not the run's: the box knows its name, but does not have it
    await refuse("no pack for a commit of the host", privateCommit, "");
    await refuse("a pack without that commit", privateCommit, good);
    await refuse("a pack that copies it from the host", privateCommit, deltaPack(privateCommit, size));
    await refuse("a pack that builds on it", privateCommit, deltaPack(privateCommit, size, "x"));
    await refuse("the same with something after the pack", privateCommit, Buffer.concat([deltaPack(privateCommit, size, "x"), Buffer.alloc(5000)]));

    const child = commit(dir, "child.txt", "x\n");
    await refuse("a commit whose parent is missing", child, pack(child, `^${tip}`));
    git(dir, "tag", "-a", "t", "-m", "t");
    const tag = git(dir, "rev-parse", "refs/tags/t");
    await refuse("a tag in place of a commit", tag, pack(tag));
    await refuse("a tree in place of a commit", git(dir, "rev-parse", `${tip}^{tree}`), good);

    // an object that git's check refuses: a tree with an entry .git
    const evilTree = execFileSync(REAL_GIT, ["mktree"], { cwd: dir, encoding: "utf8", input: `100644 blob ${git(dir, "rev-parse", `${tip}:evil.txt`)}\t.git\n` }).trim();
    const evil = git(dir, "commit-tree", evilTree, "-p", tip, "-m", "evil");
    await refuse("a tree with an entry .git", evil, pack(evil));

    assert.equal(await takeCommits(await lyingBox(tip, pack(child)), repo, "run/r1"), true);
    assert.equal(git(repo, "rev-parse", RUN), tip, "only the commit the box named, whatever else is in the pack");
    assert.equal(hostState(repo), before);
    git(repo, "fsck", "--connectivity-only");
  });
});
