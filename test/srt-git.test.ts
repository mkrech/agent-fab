// srt git and diffs: checkpoints stage regular files and ignore mount points, Linux creates
// config.worktree before srt starts, and mergedRunDiff disables external diff and textconv programs.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { commitAll, mergedRunDiff } from "../src/exec/git.ts";
import { srtProvider } from "../src/exec/srt.ts";
import {
  cleanupSrtTests,
  git,
  LINUX_TEST_SKIP,
  makeRunFixture,
  openFixture,
  REAL_GIT,
  srtReady,
  tempDir,
  withEnv,
} from "./srt-helpers.ts";

describe("srt git, checkpoints and diffs", () => {
  it("a checkpoint stages regular files and ignores non-regular mount points", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-checkpoint-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        writeFileSync(join(fixture.worktree, "regular.txt"), "regular\n");
        mkdirSync(join(fixture.worktree, "packages", "a", "b", "c", ".vscode"), { recursive: true });
        writeFileSync(join(fixture.worktree, "packages", "a", "b", "c", ".vscode", "settings.json"), "{}\n");
        execFileSync("mkfifo", [join(fixture.worktree, "mount.fifo")]);
        const target = { repo: fixture.repo, worktree: fixture.worktree, branch: `run/${fixture.id}`, id: fixture.id, sandboxed: true, sandbox };
        assert.equal(await commitAll(target, "checkpoint with a mount point"), true);
        const files = git(fixture.repo, "ls-tree", "-r", "--name-only", `run/${fixture.id}`).split("\n");
        assert.ok(files.includes("regular.txt"), "regular file committed");
        assert.ok(files.includes("packages/a/b/c/.vscode/settings.json"), "legitimate nested file with a protected name committed");
        assert.ok(!files.includes("mount.fifo"), "non-regular mount point not committed");
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it(
    "checkpoints under srt on Linux with bubblewrap mount points and stages legitimate nested files",
    { skip: process.platform !== "linux" ? "Linux only" : LINUX_TEST_SKIP, timeout: 60_000 },
    async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-linux-checkpoint-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    const worktreeGitDir = fixture.gitPaths.write[3]!;
    rmSync(join(worktreeGitDir, "config.worktree"), { force: true });
    writeFileSync(join(fixture.worktree, "regular.txt"), "regular\n");
    mkdirSync(join(fixture.worktree, "packages", "a", "b", "c", ".vscode"), { recursive: true });
    writeFileSync(join(fixture.worktree, "packages", "a", "b", "c", ".vscode", "settings.json"), "{}\n");
    writeFileSync(join(fixture.worktree, "README.md"), "# changed\n");
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        assert.equal(existsSync(join(worktreeGitDir, "config.worktree")), true, "config.worktree created before srt starts");
        const target = { repo: fixture.repo, worktree: fixture.worktree, branch: `run/${fixture.id}`, id: fixture.id, sandboxed: true, sandbox };
        assert.equal(await commitAll(target, "linux checkpoint"), true);
        const files = git(fixture.repo, "ls-tree", "-r", "--name-only", `run/${fixture.id}`).split("\n");
        assert.ok(files.includes("regular.txt"));
        assert.ok(files.includes("README.md"));
        assert.ok(files.includes("packages/a/b/c/.vscode/settings.json"), "a legitimate nested file is committed");
        for (const name of [".bashrc", ".bash_profile", ".zshrc", ".gitconfig", ".mcp.json", ".vscode"]) {
          assert.ok(!files.includes(name), `${name} mount point is not committed`);
        }
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it("mergedRunDiff does not run external diff or textconv programs for a sandboxed run", async () => {
    const root = tempDir("agent-fab-srt-diff-");
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, ".gitattributes"), "*.txt diff=evil\n");
    writeFileSync(join(repo, "data.txt"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    git(repo, "checkout", "-q", "-b", "run/abc");
    writeFileSync(join(repo, "data.txt"), "changed\n");
    git(repo, "commit", "-qam", "run change");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", "-m", "agent-fab: T (Mini, run abc)", "run/abc");
    writeFileSync(
      join(repo, ".board", "runs", "abc.json"),
      JSON.stringify({ id: "abc", sandbox: "srt", history: [], status: "succeeded" }),
    );
    const marker = join(root, "program-ran");
    const script = join(root, "textconv.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat "$1"\n`, { mode: 0o755 });
    git(repo, "config", "diff.evil.textconv", script);
    const withTextconv = await mergedRunDiff(repo, "abc");
    assert.match(withTextconv ?? "", /\+changed/);
    assert.equal(existsSync(marker), false, "textconv program did not run for a sandboxed run");

    git(repo, "config", "--unset", "diff.evil.textconv");
    const external = join(root, "external.sh");
    writeFileSync(external, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n${JSON.stringify(REAL_GIT)} diff --no-index -- "$2" "$5" || true\n`, { mode: 0o755 });
    git(repo, "config", "diff.external", external);
    const withExternal = await mergedRunDiff(repo, "abc");
    assert.match(withExternal ?? "", /\+changed/);
    assert.equal(existsSync(marker), false, "external diff program did not run for a sandboxed run");
  });
});

after(cleanupSrtTests);
