// srt availability, setup and basic invocation: messages for missing, old and Linux srt, refusing
// a run with an old srt, creating config.worktree for Linux, and passing arguments/exit codes through.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createSrtSandboxProvider, ensureSrtGitPaths, SRT_MIN_VERSION, srtProvider, srtUnavailable } from "../src/exec/srt.ts";
import {
  cleanupSrtTests,
  createManager,
  fakeBackend,
  git,
  LINUX_TEST_SKIP,
  openSrt,
  runIn,
  SRT_LINUX_TESTS,
  srtReady,
  tempDir,
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt availability and setup", () => {
  it("says srt is not supported on Linux yet", async () => {
    const why = await srtUnavailable({ platform: "linux", hostEnv: { ...process.env, AGENT_FAB_TEST_SRT_LINUX: undefined } });
    assert.match(why ?? "", /not supported on Linux/);
    assert.match(why ?? "", /"sandbox": "none"/);
  });

  it("says what to install when srt is missing or too old", async () => {
    const missing = await srtUnavailable({
      platform: "darwin",
      hostEnv: { PATH: "/nonexistent", AGENT_FAB_SRT: "srt" },
    });
    assert.match(missing ?? "", /srt was not found/);
    assert.match(missing ?? "", /@anthropic-ai\/sandbox-runtime/);
    assert.match(missing ?? "", new RegExp(SRT_MIN_VERSION.replace(/\./g, "\\.")));
    assert.match(missing ?? "", /npm install -g/);

    const root = tempDir("agent-fab-srt-old-");
    const old = join(root, "srt-old");
    writeFileSync(old, "#!/bin/sh\necho 0.0.83\n", { mode: 0o755 });
    const tooOld = await srtUnavailable({ platform: "darwin", hostEnv: { ...process.env, AGENT_FAB_SRT: old } });
    assert.match(tooOld ?? "", /srt 0\.0\.83 is too old/);
    assert.match(tooOld ?? "", /0\.0\.84/);
    assert.match(tooOld ?? "", /npm install -g @anthropic-ai\/sandbox-runtime/);

    // a provider whose command is too old refuses a run with that message
    const unavailable = createSrtSandboxProvider();
    await withEnv({ AGENT_FAB_SRT: old, AGENT_FAB_TEST_SRT_LINUX: "1" }, async () => {
      assert.match((await unavailable.unavailable()) ?? "", /too old/);
    });
  });

  it("names bwrap, socat and rg on Linux when they are missing", { skip: LINUX_TEST_SKIP }, async () => {
    const root = tempDir("agent-fab-srt-linux-");
    const fakeSrt = join(root, "srt");
    writeFileSync(fakeSrt, "#!/bin/sh\necho 0.0.84\n", { mode: 0o755 });
    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin);
    const why = await srtUnavailable({
      platform: "linux",
      hostEnv: { ...process.env, PATH: emptyBin, AGENT_FAB_SRT: fakeSrt, AGENT_FAB_TEST_SRT_LINUX: "1" },
    });
    assert.match(why ?? "", /bwrap/);
    assert.match(why ?? "", /socat/);
    assert.match(why ?? "", /rg/);
  });

  it(
    "does not start a run with an old srt and names what to install",
    { skip: process.platform === "linux" && !SRT_LINUX_TESTS ? LINUX_TEST_SKIP : false },
    async () => {
    const root = tempDir("agent-fab-srt-old-run-");
    const old = join(root, "srt-old");
    writeFileSync(old, "#!/bin/sh\necho 0.0.83\n", { mode: 0o755 });
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(
      join(repo, ".board", "config.json"),
      JSON.stringify({ sandbox: "srt" }) + "\n",
    );
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const before = git(repo, "worktree", "list");
    await withEnv({ AGENT_FAB_SRT: old, AGENT_FAB_TEST_SRT_LINUX: "1" }, async () => {
      const m = createManager({ repo, backends: [fakeBackend(() => ({ text: "done", aborted: false }))] });
      await assert.rejects(
        m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Old", { task: "Old" }),
        (err: Error) => /not available/.test(err.message) && /too old/.test(err.message) && /npm install -g/.test(err.message),
      );
      assert.equal(m.list().length, 0);
      assert.equal(git(repo, "worktree", "list"), before, "no worktree was created");
    });
    },
  );

  it("creates a missing config.worktree for Linux before srt starts, and not on macOS", () => {
    const root = tempDir("agent-fab-srt-config-worktree-");
    const worktreeGitDir = join(root, "worktrees", "app-run-x");
    mkdirSync(worktreeGitDir, { recursive: true });
    const gitPaths = (dir: string) => ({
      dir: join(root, ".git"),
      write: [join(root, ".git", "objects")],
      readOnly: [join(dir, "gitdir"), join(dir, "commondir"), join(dir, "config.worktree"), join(root, "app-run-x", ".git")],
    });
    ensureSrtGitPaths(gitPaths(worktreeGitDir), "linux");
    assert.equal(existsSync(join(worktreeGitDir, "config.worktree")), true);
    assert.equal(readFileSync(join(worktreeGitDir, "config.worktree"), "utf8"), "");
    const macWorktreeGitDir = join(root, "worktrees", "app-run-mac");
    mkdirSync(macWorktreeGitDir, { recursive: true });
    ensureSrtGitPaths(gitPaths(macWorktreeGitDir), "darwin");
    assert.equal(existsSync(join(macWorktreeGitDir, "config.worktree")), false, "macOS does not need config.worktree");
  });
});

describe("srt arguments and exit codes", () => {
  it("passes arguments with spaces, quotes, line breaks and -c / -d through unchanged and returns exit codes", async (t) => {
    if (!(await srtReady(t))) return;
    const dir = tempDir("agent-fab-srt-args-");
    const sandbox = await openSrt({ id: "args", worktree: dir });
    try {
      assert.equal(sandbox.cwd, dir);
      const args = ["a b", `"double"`, `'single'`, "line1\nline2", "-c", "-d", "--settings", "value"];
      const script = `process.stdout.write(JSON.stringify(process.argv.slice(1))); process.exit(7);`;
      const result = await runIn(sandbox, process.execPath, ["-e", script, ...args]);
      assert.equal(result.code, 7, result.err);
      assert.deepEqual(JSON.parse(result.out), args);
      const ok = await runIn(sandbox, "/bin/sh", ["-c", "echo ok"]);
      assert.equal(ok.code, 0);
      assert.equal(ok.out.trim(), "ok");
    } finally {
      await srtProvider.remove({ id: "args" });
    }
  });
});

after(cleanupSrtTests);
