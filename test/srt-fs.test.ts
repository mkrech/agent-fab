// srt filesystem rules: what a run may write and read, the closed home, main checkout and other
// runs' worktrees, TMPDIR and /tmp/claude, and removing a private home with read-only folders.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { sandboxGitPaths } from "../src/exec/git.ts";
import { ensurePrivateRunDirs, noneProvider, removePrivateRunDirs, type SandboxProvider } from "../src/exec/sandbox.ts";
import { srtProvider } from "../src/exec/srt.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import {
  cleanupSrtTests,
  collect,
  createManager,
  fakeBackend,
  git,
  liveSettings,
  makeRunFixture,
  openFixture,
  openSrt,
  privateDirs,
  REAL_GIT,
  settingsDirOf,
  sh,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt filesystem rules", () => {
  it("writes only in the worktree, private directories and named .git paths; reading the rest fails", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-fs-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".ssh"), { recursive: true });
    mkdirSync(join(personHome, ".agent-fab", "boards"), { recursive: true });
    writeFileSync(join(personHome, ".ssh", "id_rsa"), "private ssh key\n");
    writeFileSync(join(personHome, ".agent-fab", "boards", "board.sock-secret"), "control secret\n");
    writeFileSync(join(personHome, "notes.txt"), "home secret\n");
    const fixture = makeRunFixture(personHome);
    const beforeConfig = readFileSync(join(fixture.repo, ".git", "config"), "utf8");
    const beforePointer = readFileSync(join(fixture.worktree, ".git"), "utf8");
    const beforeOtherBranch = git(fixture.repo, "rev-parse", "other");
    const beforeMain = git(fixture.repo, "rev-parse", "main");
    const worktreeGitDir = fixture.gitPaths.write[3]!;
    const beforeGitDir = readFileSync(join(worktreeGitDir, "gitdir"), "utf8");
    const beforeCommon = readFileSync(join(worktreeGitDir, "commondir"), "utf8");
    const beforeConfigWorktree = readFileSync(join(worktreeGitDir, "config.worktree"), "utf8");
    const settingsDir = settingsDirOf(fixture.home);

    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      // keep one process alive so its own per-process settings file exists during the checks
      const rulesProc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none" });
      try {
        await waitFor(() => readdirSync(settingsDir).some((name) => name.endsWith(".json")), 10_000);
        const rulesFile = join(settingsDir, readdirSync(settingsDir).find((name) => name.endsWith(".json"))!);
        const beforeSettings = readFileSync(rulesFile, "utf8");
        // writing in the allowed places works
        const write = await sh(
          sandbox,
          `echo work > work.txt && echo home > "$HOME/private.txt" && echo tmp > "$TMPDIR/private.txt" && cat work.txt "$HOME/private.txt" "$TMPDIR/private.txt"`,
        );
        assert.equal(write.code, 0, write.err);
        assert.match(write.out, /work\nhome\ntmp/);
        assert.equal(readFileSync(join(fixture.worktree, "work.txt"), "utf8"), "work\n");
        assert.equal(readFileSync(join(fixture.home, "private.txt"), "utf8"), "home\n");
        assert.equal(readFileSync(join(fixture.tmpdir, "private.txt"), "utf8"), "tmp\n");

        // reading closes the home, main checkout, other worktrees and other private directories
        for (const [name, script] of [
          ["~/.ssh", `cat '${join(personHome, ".ssh", "id_rsa")}'`],
          ["the rest of the home", `cat '${join(personHome, "notes.txt")}'`],
          ["~/.agent-fab", `cat '${join(personHome, ".agent-fab", "boards", "board.sock-secret")}'`],
          ["the main checkout", `cat '${join(fixture.repo, "README.md")}'`],
          ["another run's worktree", `cat '${join(fixture.otherTree, "other-secret.txt")}'`],
          ["another run's private home", `cat '${join(fixture.otherHome, "secret.txt")}'`],
          ["another run's private tmpdir", `cat '${join(fixture.otherTmpdir, "secret.txt")}'`],
          ["the run's own rules", `cat '${rulesFile}'`],
          ["the folder of the run's rules", `ls '${settingsDir}'`],
        ] as const) {
          const read = await sh(sandbox, script);
          assert.notEqual(read.code, 0, `${name} should not be readable: ${read.out}`);
          assert.equal(read.out, "", `${name} leaked: ${read.out}`);
        }
        // what sandboxRead names (inside the closed home) and main .git can be read
        const allowed = await sh(sandbox, `cat '${join(fixture.allowedRead, "data.txt")}'`);
        assert.equal(allowed.code, 0, allowed.err);
        assert.equal(allowed.out, "allowed data\n");
        const gitHead = await sh(sandbox, `cat '${join(fixture.repo, ".git", "HEAD")}'`);
        assert.equal(gitHead.code, 0, gitHead.err);
        assert.equal(gitHead.out.trim(), "ref: refs/heads/main");

        // writing the run's rules fails
        const changeRules = await sh(sandbox, `echo x >> '${rulesFile}'`);
        assert.notEqual(changeRules.code, 0);
        const addRules = await sh(sandbox, `echo '{}' > '${join(settingsDir, "new.json")}'`);
        assert.notEqual(addRules.code, 0);
        assert.equal(readFileSync(rulesFile, "utf8"), beforeSettings);

        // writing forbidden git and checkout paths fails and changes nothing on the host
        for (const [name, script, assertHost] of [
          [".git/config", `echo '[x]' >> '${join(fixture.repo, ".git", "config")}'`, () => assert.equal(readFileSync(join(fixture.repo, ".git", "config"), "utf8"), beforeConfig)],
          [".git/hooks", `echo x > '${join(fixture.repo, ".git", "hooks", "post-commit")}'`, () => assert.equal(existsSync(join(fixture.repo, ".git", "hooks", "post-commit")), false)],
          ["the worktree's .git file", `echo x >> '${join(fixture.worktree, ".git")}'`, () => assert.equal(readFileSync(join(fixture.worktree, ".git"), "utf8"), beforePointer)],
          ["gitdir", `echo x > '${join(worktreeGitDir, "gitdir")}'`, () => assert.equal(readFileSync(join(worktreeGitDir, "gitdir"), "utf8"), beforeGitDir)],
          ["commondir", `echo x > '${join(worktreeGitDir, "commondir")}'`, () => assert.equal(readFileSync(join(worktreeGitDir, "commondir"), "utf8"), beforeCommon)],
          ["config.worktree", `echo x > '${join(worktreeGitDir, "config.worktree")}'`, () => assert.equal(readFileSync(join(worktreeGitDir, "config.worktree"), "utf8"), beforeConfigWorktree)],
          ["another branch", `git update-ref refs/heads/other HEAD`, () => assert.equal(git(fixture.repo, "rev-parse", "other"), beforeOtherBranch)],
          ["main", `git update-ref refs/heads/main HEAD`, () => assert.equal(git(fixture.repo, "rev-parse", "main"), beforeMain)],
          ["the main checkout", `echo x > '${join(fixture.repo, "new.txt")}'`, () => assert.equal(existsSync(join(fixture.repo, "new.txt")), false)],
          ["another worktree", `echo x > '${join(fixture.otherTree, "stolen.txt")}'`, () => assert.equal(existsSync(join(fixture.otherTree, "stolen.txt")), false)],
          ["another private home", `echo x > '${join(fixture.otherHome, "stolen.txt")}'`, () => assert.equal(existsSync(join(fixture.otherHome, "stolen.txt")), false)],
          ["another private tmpdir", `echo x > '${join(fixture.otherTmpdir, "stolen.txt")}'`, () => assert.equal(existsSync(join(fixture.otherTmpdir, "stolen.txt")), false)],
        ] as const) {
          const write = await sh(sandbox, script);
          assert.notEqual(write.code, 0, `${name} should be refused: ${write.out}`);
          assertHost();
        }

        // the agent commits by itself as agent-fab, without the person's git settings
        writeFileSync(join(fixture.worktree, "feature.txt"), "feature\n");
        const commit = await sh(sandbox, `git add feature.txt && git commit -q -m 'From the sandbox'`);
        assert.equal(commit.code, 0, commit.err);
        assert.equal(git(fixture.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>", `run/${fixture.id}`), "agent-fab <agent-fab@localhost>|agent-fab <agent-fab@localhost>");
      } finally {
        await rulesProc.stop().catch(() => {});
        await rulesProc.exit.catch(() => {});
        try {
          await waitFor(() => readdirSync(settingsDir).length === 0, 5_000);
        } finally {
          await srtProvider.remove({ id: fixture.id });
        }
      }
    });
  });

  it("closes the main checkout when the repo is a linked worktree outside the home, keeping its .git readable", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-linked-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const main = join(root, "main");
    mkdirSync(main);
    git(root, "init", "-q", "-b", "main", main);
    git(main, "config", "user.email", "t@t");
    git(main, "config", "user.name", "t");
    writeFileSync(join(main, "README.md"), "# main checkout\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "init");
    const linked = join(root, "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    const worktree = join(root, "linked-run-abc");
    git(linked, "worktree", "add", "-q", "-b", "run/abc", worktree);
    const secret = join(main, "main-secret.txt");
    writeFileSync(secret, "main checkout secret\n");
    const dirs = ensurePrivateRunDirs(linked, "abc");
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openSrt({
        id: "abc",
        worktree,
        repo: linked,
        home: dirs.home,
        tmpdir: dirs.tmpdir,
        sandboxRead: [],
        sandboxEnv: [],
        git: sandboxGitPaths(linked, worktree),
      });
      try {
        const mainRead = await sh(sandbox, `cat '${secret}'`);
        assert.notEqual(mainRead.code, 0, "the main checkout of a linked repo is not readable");
        assert.equal(mainRead.out, "");
        const mainWrite = await sh(sandbox, `echo x > '${join(main, "stolen.txt")}'`);
        assert.notEqual(mainWrite.code, 0);
        assert.equal(existsSync(join(main, "stolen.txt")), false);
        const linkedRead = await sh(sandbox, `cat '${join(linked, "README.md")}'`);
        assert.notEqual(linkedRead.code, 0, "the linked worktree checkout the board runs in is closed too");
        const gitHead = await sh(sandbox, `cat '${join(main, ".git", "HEAD")}'`);
        assert.equal(gitHead.code, 0, gitHead.err);
        assert.equal(gitHead.out.trim(), "ref: refs/heads/main");
      } finally {
        await srtProvider.remove({ id: "abc" });
        removePrivateRunDirs(linked, "abc");
      }
    });
  });

  it("tool discovery never reopens the main checkout or an arbitrary PATH parent", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-path-closed-");
    const personHome = join(root, "person-home");
    const repo = join(personHome, "app");
    mkdirSync(join(repo, "bin"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".env"), "SECRET=main-checkout\n");
    writeFileSync(join(repo, "bin", "tool"), "#!/bin/sh\necho tool-ok\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const worktree = join(personHome, "app-run-abc");
    git(repo, "worktree", "add", "-q", "-b", "run/abc", worktree);
    const otherTool = join(personHome, "randomproject");
    mkdirSync(join(otherTool, "bin"), { recursive: true });
    writeFileSync(join(otherTool, "secret.txt"), "random project secret\n");
    writeFileSync(join(otherTool, "bin", "other"), "#!/bin/sh\necho other-ok\n", { mode: 0o755 });
    const dirs = ensurePrivateRunDirs(repo, "abc");
    const hostPath = process.env.PATH ?? "";
    const pathWithTools = `${join(repo, "bin")}:${join(otherTool, "bin")}:${hostPath}`;
    await withEnv({ HOME: personHome, PATH: pathWithTools }, async () => {
      const sandbox = await openSrt({
        id: "abc",
        worktree,
        repo,
        home: dirs.home,
        tmpdir: dirs.tmpdir,
        sandboxRead: [],
        sandboxEnv: [],
        git: sandboxGitPaths(repo, worktree),
      });
      try {
        const settings = (await liveSettings(sandbox, dirs.home))[0]!;
        const allowRead = settings.filesystem.allowRead.map((p) => resolve(p));
        assert.ok(!allowRead.includes(repo), "the main checkout root is not opened by PATH tool discovery");
        assert.ok(!allowRead.includes(join(repo, "bin")), "the PATH bin folder in the main checkout is not opened");
        assert.ok(!allowRead.includes(join(repo, "bin", "tool")), "a PATH executable in the main checkout is not opened");
        assert.ok(!allowRead.includes(otherTool), "the parent of a PATH-discovered executable is not opened");
        assert.ok(!allowRead.includes(join(otherTool, "bin")), "the PATH bin folder of an arbitrary tool is not opened");
        const env = await sh(sandbox, `cat '${join(repo, ".env")}'`);
        assert.notEqual(env.code, 0, "the main checkout secret is not readable through PATH tool discovery");
        assert.equal(env.out, "");
        const mainRead = await sh(sandbox, `cat '${join(repo, "README.md")}'`);
        assert.notEqual(mainRead.code, 0);
        const otherSecret = await sh(sandbox, `cat '${join(otherTool, "secret.txt")}'`);
        assert.notEqual(otherSecret.code, 0, "a PATH-discovered executable opens only the executable, not its parent");
        assert.equal(otherSecret.out, "");
      } finally {
        await srtProvider.remove({ id: "abc" });
        removePrivateRunDirs(repo, "abc");
      }
    });
  });

  it("closes other runs' worktrees in another folder, also ones created after the sandbox opened", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-other-worktrees-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const repo = join(root, "app");
    mkdirSync(repo);
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const oldTree = join(root, "oldwt", "app-run-old");
    mkdirSync(dirname(oldTree), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "run/old", oldTree);
    writeFileSync(join(oldTree, "old-secret.txt"), "old run secret\n");
    const worktree = join(root, "newwt", "app-run-abc");
    mkdirSync(dirname(worktree), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "run/abc", worktree);
    const dirs = ensurePrivateRunDirs(repo, "abc");
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openSrt({
        id: "abc",
        worktree,
        repo,
        home: dirs.home,
        tmpdir: dirs.tmpdir,
        sandboxRead: [],
        sandboxEnv: [],
        git: sandboxGitPaths(repo, worktree),
      });
      try {
        const oldRead = await sh(sandbox, `cat '${join(oldTree, "old-secret.txt")}'`);
        assert.notEqual(oldRead.code, 0, "a worktree of another run in another folder is closed");
        assert.equal(oldRead.out, "");
        // a worktree that appears after the sandbox opened is closed for the next process
        const laterTree = join(root, "laterwt", "app-run-later");
        mkdirSync(dirname(laterTree), { recursive: true });
        git(repo, "worktree", "add", "-q", "-b", "run/later", laterTree);
        writeFileSync(join(laterTree, "later-secret.txt"), "later run secret\n");
        const laterRead = await sh(sandbox, `cat '${join(laterTree, "later-secret.txt")}'`);
        assert.notEqual(laterRead.code, 0, "a worktree created after open is closed for the next process");
        assert.equal(laterRead.out, "");
      } finally {
        await srtProvider.remove({ id: "abc" });
        removePrivateRunDirs(repo, "abc");
      }
    });
  });

  it("closes other worktrees and future ones when the repo name has glob characters", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-glob-repo-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const repo = join(root, "app[1]");
    mkdirSync(repo);
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const oldTree = join(root, "oldwt", "app[1]-run-old");
    mkdirSync(dirname(oldTree), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "run/old", oldTree);
    writeFileSync(join(oldTree, "old-secret.txt"), "old run secret\n");
    const worktree = join(root, "runs", "app[1]-run-abc");
    mkdirSync(dirname(worktree), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "run/abc", worktree);
    const dirs = ensurePrivateRunDirs(repo, "abc");
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openSrt({
        id: "abc",
        worktree,
        repo,
        home: dirs.home,
        tmpdir: dirs.tmpdir,
        sandboxRead: [],
        sandboxEnv: [],
        git: sandboxGitPaths(repo, worktree),
      });
      try {
        const settings = (await liveSettings(sandbox, dirs.home))[0]!;
        assert.ok(settings.filesystem.denyRead.includes(join(root, "app?1?-run-*")), "glob characters in the repo name are replaced by ?");
        const oldRead = await sh(sandbox, `cat '${join(oldTree, "old-secret.txt")}'`);
        assert.notEqual(oldRead.code, 0, "another worktree of the bracketed repo is closed");
        assert.equal(oldRead.out, "");

        // a process already running when a matching later worktree appears is denied by the pattern
        const laterTree = join(root, "app[1]-run-later");
        const laterSecret = join(laterTree, "later-secret.txt");
        const proc = sandbox.spawn("/bin/sh", ["-c", `echo yes > started && while [ ! -f go ]; do sleep 0.05; done; cat '${laterSecret}'`], { stdin: "none" });
        const out = collect(proc.stdout);
        await waitFor(() => existsSync(join(worktree, "started")), 10_000);
        git(repo, "worktree", "add", "-q", "-b", "run/later", laterTree);
        writeFileSync(laterSecret, "later run secret\n");
        writeFileSync(join(worktree, "go"), "1");
        const exit = await proc.exit;
        assert.notEqual(exit.code, 0, "the running process cannot read the later worktree matching the escaped pattern");
        assert.equal(out.text(), "");
      } finally {
        await srtProvider.remove({ id: "abc" });
        removePrivateRunDirs(repo, "abc");
      }
    });
  });

  it("keeps TMPDIR the run's temporary folder and closes /tmp/claude", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-tmp-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    // a host file a run must not read in /tmp/claude, which srt opens for every sandbox
    mkdirSync("/tmp/claude", { recursive: true });
    const hostSecret = `/tmp/claude/agent-fab-srt-host-${process.pid}-${Date.now()}`;
    writeFileSync(hostSecret, "host secret\n");
    try {
      await withEnv({ HOME: personHome }, async () => {
        const sandbox = await openFixture(fixture);
        try {
          const r = await sh(sandbox, `printf '%s' "$TMPDIR" && echo probe > "$TMPDIR/probe" && cat "$TMPDIR/probe"`);
          assert.equal(r.code, 0, r.err);
          assert.equal(r.out, `${fixture.tmpdir}probe\n`);
          assert.equal(readFileSync(join(fixture.tmpdir, "probe"), "utf8"), "probe\n");

          const writeShared = await sh(sandbox, `echo x > /tmp/claude/agent-fab-srt-probe-${process.pid}`);
          assert.notEqual(writeShared.code, 0, "writing /tmp/claude should be closed");
          assert.equal(existsSync(`/tmp/claude/agent-fab-srt-probe-${process.pid}`), false);

          const readShared = await sh(sandbox, `cat '${hostSecret}'`);
          assert.notEqual(readShared.code, 0, "reading /tmp/claude should be closed");
          assert.equal(readShared.out, "");
        } finally {
          await srtProvider.remove({ id: fixture.id });
        }
      });
    } finally {
      rmSync(hostSecret, { force: true });
    }
  });

  it("removes a private home with read-only folders (as Go's module cache leaves) and logs a path it cannot remove", { skip: SKIP_IN_SANDBOX }, async (t) => {
    const root = tempDir("agent-fab-srt-remove-");
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    // direct removal with read-only folders and a link that must not be followed
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    const dirs = ensurePrivateRunDirs(repo, "ro-run");
    privateDirs.push({ repo, id: "ro-run" });
    mkdirSync(join(dirs.home, "cache", "nested"), { recursive: true });
    writeFileSync(join(dirs.home, "cache", "nested", "file"), "x\n");
    symlinkSync(outside, join(dirs.home, "cache", "lnk"), "dir");
    chmodSync(join(dirs.home, "cache", "nested"), 0o500);
    chmodSync(join(dirs.home, "cache"), 0o500);
    chmodSync(dirs.tmpdir, 0o500);
    removePrivateRunDirs(repo, "ro-run");
    assert.equal(existsSync(dirs.home), false);
    assert.equal(existsSync(dirs.tmpdir), false);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep\n", "a link in the private home was not followed");

    // when remove fails, the run still closes and the daemon log names the path
    const git = REAL_GIT;
    execFileSync(git, ["init", "-q", "-b", "main", repo]);
    execFileSync(git, ["config", "user.email", "t@t"], { cwd: repo });
    execFileSync(git, ["config", "user.name", "t"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    execFileSync(git, ["add", "-A"], { cwd: repo });
    execFileSync(git, ["commit", "-qm", "init"], { cwd: repo });
    const provider: SandboxProvider = {
      id: "testbox",
      async unavailable() {
        return undefined;
      },
      async open(run) {
        return noneProvider.open(run);
      },
      async remove() {},
    };
    const logs: string[] = [];
    const m = createManager({
      repo,
      backends: [fakeBackend(async ({ cwd }) => { writeFileSync(join(cwd, "done.txt"), "x\n"); return { text: "done", aborted: false }; })],
      sandboxProvider: provider,
      log: (message) => logs.push(message),
    });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Close", { task: "Close" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    // make the private sandbox directory unremovable: its parent becomes a regular file
    rmSync(join(repo, ".board", "sandboxes"), { recursive: true, force: true });
    writeFileSync(join(repo, ".board", "sandboxes"), "not a directory\n");
    try {
      await m.discard(state.id);
      assert.equal(m.get(state.id), undefined, "the run still closes");
      const badPath = join(repo, ".board", "sandboxes", state.id);
      assert.ok(logs.some((line) => line.includes("could not remove") && line.includes(badPath)), `daemon log names the path: ${logs.join("\n")}`);
    } finally {
      rmSync(join(repo, ".board", "sandboxes"), { force: true });
    }
  });
});

after(cleanupSrtTests);
