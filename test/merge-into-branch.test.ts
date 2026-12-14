// Merging into a branch that no worktree has checked out (git merge-tree, commit-tree, update-ref).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MergeConflictError, branchExists, checkedOutBranches, mergeIntoBranch } from "../src/exec/git.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-merge-")));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** main with a.txt; side and feat branch off it, each with its own commit; main stays checked out */
function repo(name: string, featText: string): string {
  const dir = join(root, name);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  const commit = (branch: string, file: string, text: string) => {
    git(dir, "checkout", "-q", branch);
    writeFileSync(join(dir, file), text);
    git(dir, "add", file);
    git(dir, "commit", "-q", "-m", `${branch}: ${file}`);
  };
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "branch", "side");
  git(dir, "branch", "feat");
  commit("side", "a.txt", "side\n");
  commit("feat", featText === "conflict" ? "a.txt" : "b.txt", featText === "conflict" ? "feat\n" : "b\n");
  git(dir, "checkout", "-q", "main");
  return dir;
}

describe("mergeIntoBranch", () => {
  it("makes the --no-ff merge commit on the branch and leaves the checkout alone", async () => {
    const dir = repo("clean", "b");
    const side = git(dir, "rev-parse", "side");
    const feat = git(dir, "rev-parse", "feat");
    const commit = await mergeIntoBranch(dir, "feat", "side", "merge feat");
    assert.equal(git(dir, "rev-parse", "side"), commit);
    assert.equal(git(dir, "rev-parse", "side^1"), side);
    assert.equal(git(dir, "rev-parse", "side^2"), feat);
    assert.equal(git(dir, "show", "side:a.txt"), "side");
    assert.equal(git(dir, "show", "side:b.txt"), "b");
    assert.equal(git(dir, "log", "-1", "--format=%an|%s", "side"), "agent-fab|merge feat");
    assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(dir, "status", "--porcelain"), "");
  });

  it("merges a tag too (a run's last version)", async () => {
    const dir = repo("tag", "b");
    git(dir, "tag", "v1", "feat");
    await mergeIntoBranch(dir, "v1", "side", "merge v1");
    assert.equal(git(dir, "show", "side:b.txt"), "b");
  });

  it("refuses conflicts and a checked-out branch without changing anything", async () => {
    const dir = repo("conflict", "conflict");
    const side = git(dir, "rev-parse", "side");
    await assert.rejects(mergeIntoBranch(dir, "feat", "side", "m"), (err: unknown) => {
      assert.ok(err instanceof MergeConflictError);
      assert.deepEqual(err.files, ["a.txt"]);
      return true;
    });
    assert.equal(git(dir, "rev-parse", "side"), side);
    await assert.rejects(
      mergeIntoBranch(dir, "side", "main", "m"),
      /^GitError: "main" is checked out in .*conflict, which would fall behind its own branch\. Merge side there \(git merge --no-ff side\) .*nothing was merged$/,
    );
    await assert.rejects(mergeIntoBranch(dir, "feat", "nope", "m"), /The base branch "nope" does not exist \(any more\); nothing was merged/);
  });

  it("knows which branches are checked out and which exist", async () => {
    const dir = repo("list", "b");
    git(dir, "worktree", "add", "-q", join(root, "list-side"), "side");
    const branches = await checkedOutBranches(dir);
    assert.equal(branches.get("main"), dir);
    assert.equal(branches.get("side"), join(root, "list-side"));
    assert.equal(branches.has("feat"), false);
    assert.equal(await branchExists(dir, "feat"), true);
    assert.equal(await branchExists(dir, "nope"), false);
  });
});
