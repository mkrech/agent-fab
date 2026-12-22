// agent-fab's own commits and tags run no repo hook; commits by the person or agent, and merges, keep them.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { commitAll, mergeRun, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-hooks-")));
  roots.push(root);
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Write an executable hook that appends its name to the marker file */
function writeHook(dir: string, name: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`);
  execFileSync("chmod", ["+x", path]);
}

describe("git hooks during agent-fab commits", () => {
  it("runs no hook from .git/hooks or core.hooksPath during a checkpoint", async () => {
    const repo = makeRepo("checkpoint");
    const marker = join(repo, "ran");
    writeHook(join(repo, ".husky"), "post-commit", marker);
    writeHook(join(repo, ".git", "hooks"), "post-commit", marker);
    git(repo, "config", "core.hooksPath", ".husky");

    writeFileSync(join(repo, "a.txt"), "changed\n");
    assert.equal(await commitAll(repo, "agent-fab(run): checkpoint"), true);
    assert.equal(existsSync(marker), false, "no post-commit hook ran");

    // The hooks do run for a commit the agent or the person makes with plain git
    writeFileSync(join(repo, "a.txt"), "by hand\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "by hand");
    assert.equal(existsSync(marker), true, "a plain git commit still runs the hook");
    assert.equal(git(repo, "config", "--get", "core.hooksPath"), ".husky", "the config is not changed");
  });

  it("runs no hook from .git/hooks during a checkpoint when core.hooksPath is unset", async () => {
    const repo = makeRepo("git-hooks");
    const marker = join(repo, "ran");
    writeHook(join(repo, ".git", "hooks"), "post-commit", marker);

    writeFileSync(join(repo, "a.txt"), "changed\n");
    assert.equal(await commitAll(repo, "agent-fab(run): checkpoint"), true);
    assert.equal(existsSync(marker), false, "no post-commit hook ran");
  });

  it("runs no hook during a version tag, but a plain tag still does", async () => {
    const repo = makeRepo("tag");
    const marker = join(repo, "ran");
    writeHook(join(repo, ".husky"), "reference-transaction", marker);
    git(repo, "config", "core.hooksPath", ".husky");

    // reference-transaction is the hook git runs when a ref changes, tags included
    git(repo, "tag", "by-hand");
    assert.equal(existsSync(marker), true, "a plain git tag runs the hook");
    rmSync(marker);

    await tagHead(repo, "run/abc/v1", "version 1");
    assert.equal(existsSync(marker), false, "no hook ran for the version tag");
    assert.equal(git(repo, "tag", "--list", "run/abc/v1"), "run/abc/v1");
  });

  it("runs no hook for the final commit before a merge, and runs post-merge for the merge", async () => {
    const repo = makeRepo("merge");
    const marker = join(repo, "ran");
    const hooks = join(repo, ".hooks");
    writeHook(hooks, "post-commit", marker);
    writeHook(hooks, "post-merge", marker);
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    writeFileSync(
      join(repo, ".board", "workflows", "mini.dot"),
      `digraph Mini {
        graph [goal="{{ inputs.task }}"]
        start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="Build {{ goal }}"]
        start -> implement -> exit
      }`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "workflow");
    git(repo, "config", "core.hooksPath", hooks);

    const manager = new RunManager({
      repo,
      executors: () => ({
        async openSession(options) {
          return {
            async prompt() {
              writeFileSync(join(options.cwd, "feature.txt"), "new\n");
              return { text: "done", aborted: false };
            },
            async steer() {},
            async followUp() {},
            async abort() {},
            async close() {},
          };
        },
        runCommand: runShell,
        checkpoint: commitAll,
      }),
    });
    const workflow = manager.listWorkflows().find((w) => w.name === "Mini");
    assert.ok(workflow);
    const state = await manager.createRun(workflow.path, "Feature", { task: "Feature" });
    const start = Date.now();
    while (state.status !== "succeeded" && state.status !== "failed") {
      if (Date.now() - start > 10_000) throw new Error("Timeout");
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(state.status, "succeeded", state.error);

    // Pending change merged by the final commit before the merge
    writeFileSync(join(state.worktree, "feature.txt"), "newer\n");
    await manager.merge(state.id);

    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "newer\n");
    const ran = readFileSync(marker, "utf8");
    assert.doesNotMatch(ran, /post-commit/, "the final commit ran no post-commit hook");
    assert.match(ran, /post-merge/, "the merge into the checked-out branch ran post-merge");
  });

  it("runs hooks when mergeRun merges into the checked-out branch", async () => {
    const repo = makeRepo("merge-run");
    const marker = join(repo, "ran");
    writeHook(join(repo, ".git", "hooks"), "post-merge", marker);
    git(repo, "checkout", "-q", "-b", "run/x");
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "run change");
    git(repo, "checkout", "-q", "main");

    await mergeRun(repo, "run/x", "main", "agent-fab: merge run");
    assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "b\n");
    assert.equal(existsSync(marker), true, "post-merge ran for the merge");
  });
});
