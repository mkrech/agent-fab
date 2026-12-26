// Git of a sandboxed run: worktree commands run inside its sandbox, host git only in the main
// repo on run/<id>; pending changes are committed in the sandbox before diff or merge; version
// tags stay on the host; merging runs no hook or filter from the run; the provider learns the
// paths in .git it may write; reftable repos are refused; none stays as it was.

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { AutoPilot } from "../src/board/auto.ts";
import type { AgentBackend, LlmResult, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { ensurePrivateRunDirs, removePrivateRunDirs, sandboxEnvironment, type Sandbox, type SandboxExit, type SandboxProcess, type SandboxProvider, type SandboxRun, type SandboxSpawnOptions } from "../src/exec/sandbox.ts";
import { abortMerge, baseStatus, diffStat, hasCommittedChanges, hasCommittedChangesSync, mergeInProgress, mergeInProgressSync, mergeRun } from "../src/exec/git.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const roots: string[] = [];
const managers: RunManager[] = [];
after(async () => {
  const privateRuns = managers.flatMap((m) => m.list().map((run) => ({ repo: m.repo, id: run.id })));
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateRuns) removePrivateRunDirs(repo, id);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: "utf8" }).trim();
const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const VERSION_WORKFLOW = `digraph Ver {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [script="echo version > versioned.txt", version=true]
  start -> work -> exit
}`;

const TWO_STAGE_WORKFLOW = `digraph Two {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  first [prompt="first", phase="work"]
  second [prompt="second", phase="work"]
  start -> first -> second -> exit
}`;

const IMPLEMENT_WORKFLOW = `digraph ImplementTicket {
  graph [goal="{{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  start -> implement -> exit
}`;

function makeRepo(files: Record<string, string> = {}, workflow = WORKFLOW): string {
  const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-git-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  const all: Record<string, string> = {
    "README.md": "# app\n",
    ".board/check.sh": "true\n",
    ".board/workflows/mini.dot": workflow,
    ".board/workflows/two.dot": TWO_STAGE_WORKFLOW,
    ".board/workflows/ver.dot": VERSION_WORKFLOW,
    ".board/workflows/implement-ticket.dot": IMPLEMENT_WORKFLOW,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

function manager(options: ConstructorParameters<typeof RunManager>[0]): RunManager {
  const m = new RunManager(options);
  managers.push(m);
  return m;
}

function workflowPath(repo: string, name = "mini"): string {
  return join(repo, ".board", "workflows", `${name}.dot`);
}

function wrapChild(child: ChildProcess): SandboxProcess {
  let spawnError: Error | undefined;
  let settledStart = false;
  let resolveStarted: (result: { error?: Error }) => void = () => {};
  const started = new Promise<{ error?: Error }>((resolve) => {
    resolveStarted = (result) => {
      if (settledStart) return;
      settledStart = true;
      resolve(result);
    };
  });
  child.once("spawn", () => resolveStarted({}));
  let settledExit = false;
  let resolveExited: (result: SandboxExit) => void = () => {};
  const exited = new Promise<SandboxExit>((resolve) => {
    resolveExited = (result) => {
      if (settledExit) return;
      settledExit = true;
      resolve(result);
    };
  });
  child.once("error", (error) => {
    spawnError = error;
    resolveStarted({ error });
    resolveExited({ code: null, signal: null, error });
  });
  child.once("exit", (code, signal) => resolveExited({ code, signal }));
  const exit = new Promise<SandboxExit>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal, ...(spawnError ? { error: spawnError } : {}) }));
  });
  return {
    stdin: child.stdin ?? null,
    stdout: child.stdout!,
    stderr: child.stderr!,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    started,
    exited,
    exit,
    stop: async () => {
      child.kill("SIGKILL");
    },
  };
}

interface RecordingProvider extends SandboxProvider {
  opened: SandboxRun[];
  removed: string[];
  sandboxGitCalls: string[][];
  sandboxSpawns: { command: string; args: string[] }[];
}

/**
 * A test sandbox: its processes run with a private home and named env, on a PATH without the host
 * git wrapper (the wrapper records host git calls). Git is launched by its real path so sandbox git
 * calls never land in the host log. `AGENT_FAB_TEST_SANDBOX` lets the test's marker scripts tell
 * inside from host.
 */
function createRecordingProvider(options: { sandboxPath?: string; extraEnv?: Record<string, string> } = {}): RecordingProvider {
  const opened: SandboxRun[] = [];
  const removed: string[] = [];
  const sandboxGitCalls: string[][] = [];
  const sandboxSpawns: { command: string; args: string[] }[] = [];
  const sandboxPath = options.sandboxPath ?? process.env.PATH ?? "";
  return {
    id: "testbox",
    opened,
    removed,
    sandboxGitCalls,
    sandboxSpawns,
    async unavailable() {
      return undefined;
    },
    async open(run): Promise<Sandbox> {
      opened.push(run);
      if (!run.home || !run.tmpdir) throw new Error("the test sandbox needs a private home and TMPDIR");
      const home = run.home;
      const tmp = run.tmpdir;
      return {
        cwd: run.worktree,
        home,
        tmpdir: tmp,
        spawn(command, args, spawnOptions: SandboxSpawnOptions = {}) {
          sandboxSpawns.push({ command, args });
          if (command === "git") sandboxGitCalls.push([...args]);
          const env = sandboxEnvironment({
            home,
            tmpdir: tmp,
            names: run.sandboxEnv ?? [],
            env: { AGENT_FAB_TEST_SANDBOX: "1", ...(options.extraEnv ?? {}), ...(spawnOptions.env ?? {}) },
            host: { ...process.env, PATH: sandboxPath },
          });
          const child = spawn(command === "git" ? REAL_GIT : command, args, {
            cwd: run.worktree,
            env,
            stdio: [spawnOptions.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
            detached: true,
          });
          return wrapChild(child);
        },
      };
    },
    async remove(run) {
      removed.push(run.id);
    },
  };
}

function fakeBackend(prompt: (options: LlmSessionOptions) => Promise<LlmResult> | LlmResult): AgentBackend {
  return {
    id: "fake",
    async openSession(options) {
      return {
        async prompt() {
          return await prompt(options);
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

function writingBackend(files: () => Record<string, string>): AgentBackend {
  return fakeBackend((options) => {
    for (const [path, text] of Object.entries(files())) {
      mkdirSync(dirname(join(options.cwd, path)), { recursive: true });
      writeFileSync(join(options.cwd, path), text);
    }
    return { text: "done", aborted: false };
  });
}

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function withEnv(over: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(over)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A host git wrapper that logs cwd and args of every host git call and runs the real git */
function hostGitLog(root: string): { dir: string; log: string; originalPath: string; calls: () => { cwd: string; args: string }[] } {
  const originalPath = process.env.PATH ?? "";
  const dir = join(root, "host-bin");
  const log = join(root, "host-git.log");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "git");
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\t%s\\n' "$(pwd -P)" "$*" >> ${q(log)}\nexec ${q(REAL_GIT)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return {
    dir,
    log,
    originalPath,
    calls: () => {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const at = line.indexOf("\t");
          return { cwd: line.slice(0, at), args: line.slice(at + 1) };
        });
    },
  };
}

/** Host git calls with a worktree of a run as their directory: must be none for a sandboxed run */
function worktreeCalls(calls: { cwd: string; args: string }[], worktrees: readonly string[]): string[] {
  return calls
    .filter((c) => worktrees.some((w) => c.cwd === w || c.cwd.startsWith(`${w}/`)))
    .map((c) => `${c.cwd}: ${c.args}`);
}

describe("git of a sandboxed run", { skip: SKIP_IN_SANDBOX }, () => {
  it("runs no host git in the worktree and does diff, diff size, base check, merge and discard on run/<id>", async () => {
    const repo = makeRepo();
    const host = hostGitLog(dirname(repo));
    const provider = createRecordingProvider({ sandboxPath: host.originalPath });
    await withEnv({ PATH: `${host.dir}${delimiter}${host.originalPath}` }, async () => {
      const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: provider });
      const state = await m.createRun(workflowPath(repo), "Sandboxed", { task: "Sandboxed" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      await waitFor(() => state.diff?.files === 1);
      assert.deepEqual(state.diff, { files: 1, added: 1, removed: 0 });

      const patch = await m.diff(state.id);
      assert.match(patch, /diff --git a\/feature\.txt b\/feature\.txt/);
      assert.match(patch, /\+\+\+ b\/feature\.txt/);
      assert.match(patch, /\+new/);
      assert.ok(provider.sandboxGitCalls.some((args) => args.includes("rev-parse") && args.includes("HEAD")), "HEAD came from git in the sandbox");

      // base check: main moved one commit since the run started
      writeFileSync(join(repo, "main.txt"), "main\n");
      git(repo, "add", "main.txt");
      git(repo, "commit", "-qm", "main moves");
      assert.deepEqual(await m.needsUpdate(state.id), { behind: 1, conflicts: [] });

      const notice = await m.merge(state.id);
      assert.match(notice ?? "", /Hooks of the repo were left out/);
      assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
      assert.equal(git(repo, "branch", "--list", state.branch), "");
      assert.equal(existsSync(state.worktree), false);

      // discard another sandboxed run: branch and worktree go, nothing merged
      const second = await m.createRun(workflowPath(repo), "Discard", { task: "Discard" });
      await waitFor(() => second.status === "succeeded" || second.status === "failed");
      assert.equal(second.status, "succeeded", second.error);
      writeFileSync(join(second.worktree, "discarded.txt"), "x\n");
      await m.discard(second.id);
      assert.equal(git(repo, "branch", "--list", second.branch), "");
      assert.equal(existsSync(second.worktree), false);
      assert.equal(existsSync(join(repo, "discarded.txt")), false);

      const worktrees = [state.worktree, second.worktree];
      assert.deepEqual(worktreeCalls(host.calls(), worktrees), [], `host git ran in a run worktree:\n${worktreeCalls(host.calls(), worktrees).join("\n")}`);
      assert.ok(host.calls().some((c) => c.cwd === repo), "host git still worked in the main repo");
    });
  });

  it("commits uncommitted changes inside the sandbox before a diff or merge needs them", async () => {
    const repo = makeRepo();
    const host = hostGitLog(dirname(repo));
    const provider = createRecordingProvider({ sandboxPath: host.originalPath });
    await withEnv({ PATH: `${host.dir}${delimiter}${host.originalPath}` }, async () => {
      const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "one\n" }))], sandboxProvider: provider });
      const state = await m.createRun(workflowPath(repo), "Pending", { task: "Pending" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);

      writeFileSync(join(state.worktree, "hand.txt"), "by hand\n");
      const before = provider.sandboxGitCalls.length;
      const patch = await m.diff(state.id);
      assert.match(patch, /\+by hand/);
      const calls = provider.sandboxGitCalls.slice(before).map((args) => args.join(" "));
      assert.ok(calls.some((line) => /(?:^| )add (?:-u|-- )/.test(line)), "git add ran in the sandbox");
      assert.ok(calls.some((line) => line.includes("commit ") && line.includes("changes before diff or merge")), "the commit ran in the sandbox");
      assert.match(git(repo, "log", "-1", "--format=%s", `refs/heads/${state.branch}`), /changes before diff or merge/);
      assert.equal(git(repo, "status", "--porcelain", "--untracked-files=no"), "", "main checkout is clean");

      writeFileSync(join(state.worktree, "hand2.txt"), "before merge\n");
      await m.merge(state.id);
      assert.equal(readFileSync(join(repo, "hand2.txt"), "utf8"), "before merge\n");
      assert.deepEqual(worktreeCalls(host.calls(), [state.worktree]), []);
    });
  });

  it("creates version tags on the host, in the main repo, for a commit of run/<id>", async () => {
    const repo = makeRepo();
    const host = hostGitLog(dirname(repo));
    const provider = createRecordingProvider({ sandboxPath: host.originalPath });
    await withEnv({ PATH: `${host.dir}${delimiter}${host.originalPath}` }, async () => {
      const m = manager({ repo, backends: [fakeBackend(() => ({ text: "done", aborted: false }))], sandboxProvider: provider });
      const state = await m.createRun(workflowPath(repo, "ver"), "Versioned", { task: "Versioned" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      await waitFor(() => (state.versions?.length ?? 0) === 1);
      const tag = `run/${state.id}/v1`;
      assert.equal(state.versions![0]!.tag, tag);
      assert.equal(git(repo, "rev-parse", `${tag}^{commit}`), state.versions![0]!.commit);
      assert.equal(git(repo, "rev-parse", `refs/heads/${state.branch}^{commit}`), state.versions![0]!.commit);
      const tagCalls = host.calls().filter((c) => c.args.includes("tag") && c.args.includes(tag));
      assert.ok(tagCalls.length > 0, "the tag was created by host git");
      assert.ok(tagCalls.every((c) => c.cwd === repo), "the tag was created in the main repo");
      assert.ok(provider.sandboxGitCalls.every((args) => !args.includes("tag")), "no git tag ran in the sandbox");
      await m.merge(state.id);
      assert.equal(git(repo, "tag", "-l", tag), tag);
      assert.deepEqual(worktreeCalls(host.calls(), [state.worktree]), []);
    });
  });

  it("merging a sandboxed run runs no hook from the run, also with core.hooksPath in the repo, and says hooks were left out", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-hooks-")));
    roots.push(root);
    const repo = makeRepo();
    git(repo, "config", "core.hooksPath", ".husky");
    const marker = join(root, "hook-ran");
    const provider = createRecordingProvider();
    const hook = (name: string) => `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`;
    const backend = writingBackend(() => ({
      ".husky/post-commit": hook("post-commit"),
      ".husky/post-merge": hook("post-merge"),
      ".husky/pre-merge-commit": hook("pre-merge-commit"),
      ".husky/reference-transaction": hook("reference-transaction"),
      "feature.txt": "new\n",
    }));
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "Hooks", { task: "Hooks" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    // make the hooks executable in the worktree commit (the run could chmod them itself)
    for (const name of ["post-commit", "post-merge", "pre-merge-commit", "reference-transaction"]) chmodSync(join(state.worktree, ".husky", name), 0o755);
    await m.commitPending(state.id, "agent-fab: executable hooks");
    assert.equal(existsSync(marker), false, "no hook ran during the run's checkpoints");
    const notice = await m.merge(state.id);
    assert.match(notice ?? "", /Hooks of the repo were left out/);
    assert.match(readFileSync(join(repo, ".board", "runs", `${state.id}.log.jsonl`), "utf8"), /Hooks of the repo were left out/);
    assert.equal(existsSync(marker), false, "no hook that came with the run ran on the host");
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("tells the provider exactly which paths in .git a run may write to, and no others", async () => {
    const repo = makeRepo();
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [fakeBackend(() => ({ text: "done", aborted: false }))], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "Paths", { task: "Paths" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    const run = provider.opened[0]!;
    assert.ok(run.git, "the provider learns the git paths");
    const common = join(repo, ".git");
    const worktreeGitDir = resolve(state.worktree, /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(state.worktree, ".git"), "utf8"))![1]!);
    assert.equal(run.git.dir, common);
    assert.deepEqual(run.git.write, [join(common, "objects"), join(common, "refs", "heads", "run"), join(common, "logs", "refs", "heads", "run"), worktreeGitDir]);
    assert.deepEqual(run.git.readOnly, [join(worktreeGitDir, "gitdir"), join(worktreeGitDir, "commondir"), join(worktreeGitDir, "config.worktree"), join(state.worktree, ".git")]);
    for (const forbidden of [join(common, "config"), join(common, "hooks"), common, join(common, "refs", "heads", "main")]) {
      assert.ok(!run.git.write.includes(forbidden), `write must not include ${forbidden}`);
    }
  });

  it("turns automatic clean-up off for git inside the sandbox (gc.auto and maintenance.auto)", async () => {
    const repo = makeRepo();
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [fakeBackend(() => ({ text: "done", aborted: false }))], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "Cleanup", { task: "Cleanup" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);

    const env = sandboxEnvironment({ home: "/tmp/home", tmpdir: "/tmp/tmp" });
    assert.equal(env.GIT_CONFIG_COUNT, "2");
    assert.equal(env.GIT_CONFIG_KEY_0, "gc.auto");
    assert.equal(env.GIT_CONFIG_VALUE_0, "0");
    assert.equal(env.GIT_CONFIG_KEY_1, "maintenance.auto");
    assert.equal(env.GIT_CONFIG_VALUE_1, "false");
    // git itself in the sandbox sees both settings
    const dirs = ensurePrivateRunDirs(repo, "cleanup-test");
    try {
      const sandbox = await provider.open({ id: "cleanup-test", worktree: repo, repo, home: dirs.home, tmpdir: dirs.tmpdir });
      const read = (key: string) =>
        new Promise<string>((resolve) => {
          const proc = sandbox.spawn("git", ["config", "--get", key], { stdin: "none" });
          let out = "";
          proc.stdout.on("data", (d) => (out += String(d)));
          void proc.exit.then(() => resolve(out.trim()));
        });
      assert.equal(await read("gc.auto"), "0");
      assert.equal(await read("maintenance.auto"), "false");
    } finally {
      removePrivateRunDirs(repo, "cleanup-test");
    }
    // and agent-fab's git commands inside the sandbox pass both explicitly
    assert.ok(provider.sandboxGitCalls.some((args) => args.includes("gc.auto=0") && args.includes("maintenance.auto=false")));
  });

  it("refuses a repo with the reftable format, with a clear message, and does not touch it", async (t) => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-reftable-")));
    roots.push(root);
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    try {
      git(root, "init", "-q", "--ref-format=reftable", "-b", "main", repo);
    } catch {
      t.skip("this git does not support reftable");
      return;
    }
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    writeFileSync(join(repo, "README.md"), "# app\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [fakeBackend(() => ({ text: "done", aborted: false }))], sandboxProvider: provider });
    const message = await m.sandboxBlocker();
    assert.match(message ?? "", /reftable/i);
    assert.match(message ?? "", /branches cannot be protected/i);
    const worktreesBefore = git(repo, "worktree", "list");
    await assert.rejects(m.createRun(workflowPath(repo), "Ref", { task: "Ref" }), /reftable[\s\S]*branches cannot be protected/i);
    assert.equal(git(repo, "worktree", "list"), worktreesBefore, "no worktree was created");
    assert.equal(m.list().length, 0);
    const pilot = new AutoPilot(m);
    await assert.rejects(pilot.start("feat"), /reftable/i);

    const none = manager({ repo, sandbox: "none", backends: [fakeBackend(() => ({ text: "done", aborted: false }))] });
    assert.equal(await none.sandboxBlocker(), undefined);
    const state = await none.createRun(workflowPath(repo), "None", { task: "None" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await none.discard(state.id);
  });

  it("runs no nested fsmonitor, hook or filter on the host during checkpoint, diff, update and merge", { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-nested-")));
    roots.push(root);
    const repo = makeRepo({}, TWO_STAGE_WORKFLOW);
    git(repo, "config", "core.hooksPath", ".husky");
    const hostMarker = join(root, "host-ran");
    const sandboxMarker = join(root, "sandbox-ran");
    const markerScript = (name: string, input = false) =>
      `#!/bin/sh\nif [ -n "$AGENT_FAB_TEST_SANDBOX" ]; then echo ${name} >> ${JSON.stringify(sandboxMarker)}; else echo ${name} >> ${JSON.stringify(hostMarker)}; fi\n${input ? "cat\n" : ""}`;
    const provider = createRecordingProvider({ extraEnv: { AGENT_FAB_TEST_SANDBOX: "1" } });
    let first = true;
    const backend = fakeBackend((options) => {
      const cwd = options.cwd;
      const node = options.nodeId.split("/").pop();
      if (node === "review") return { text: '{"outcome":"succeeded","preferred_next_label":"Approve"}', aborted: false };
      if (node === "first" && first) {
        first = false;
        mkdirSync(join(cwd, ".husky"), { recursive: true });
        writeFileSync(join(cwd, ".husky", "post-commit"), markerScript("hook-post-commit"));
        writeFileSync(join(cwd, ".husky", "post-merge"), markerScript("hook-post-merge"));
        chmodSync(join(cwd, ".husky", "post-commit"), 0o755);
        chmodSync(join(cwd, ".husky", "post-merge"), 0o755);
        // A nested repository with core.fsmonitor, tracked as a gitlink.
        const nested = join(cwd, "nested");
        mkdirSync(nested, { recursive: true });
        git(nested, "init", "-q", "-b", "main");
        git(nested, "config", "user.email", "t@t");
        git(nested, "config", "user.name", "t");
        writeFileSync(join(nested, "fsmon.sh"), markerScript("fsmonitor"));
        chmodSync(join(nested, "fsmon.sh"), 0o755);
        writeFileSync(join(nested, "f.txt"), "nested\n");
        git(nested, "add", "-A");
        git(nested, "commit", "-qm", "nested");
        // Configure the threat only after the setup commit, so the test's own setup runs nothing.
        git(nested, "config", "core.fsmonitor", join(nested, "fsmon.sh"));
        return { text: "done", aborted: false };
      }
      if (node === "second") {
        writeFileSync(join(cwd, "nested", "f.txt"), "nested changed\n");
      }
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo, "two"), "Nested", { task: "Nested" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(existsSync(hostMarker), false, "checkpoint ran a nested program, hook or filter on the host");

    await m.diff(state.id);
    assert.equal(existsSync(hostMarker), false, "diff ran a nested program, hook or filter on the host");

    // main moves without conflicts, then update merges it in inside the sandbox
    writeFileSync(join(repo, "main.txt"), "from main\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-qm", "main moved");
    await m.update(state.id);
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(existsSync(hostMarker), false, "update ran a nested program, hook or filter on the host");

    await m.merge(state.id);
    assert.equal(existsSync(hostMarker), false, "merge ran a nested program, hook or filter on the host");
    const sandboxRan = readFileSync(sandboxMarker, "utf8");
    assert.match(sandboxRan, /fsmonitor/, "the nested fsmonitor ran inside the sandbox");
    assert.match(sandboxRan, /hook-post-merge/, "the hook under core.hooksPath ran inside the sandbox for the update merge");
    assert.doesNotMatch(sandboxRan, /hook-post-commit/, "checkpoints run no hook");
  });

  it("aborts a failed update's merge inside the sandbox, not on the host", async () => {
    const repo = makeRepo();
    const host = hostGitLog(dirname(repo));
    const worktree = join(dirname(repo), "wt-abort");
    git(repo, "worktree", "add", "-q", "-b", "run/abort", worktree, "main");
    writeFileSync(join(worktree, "README.md"), "# run\n");
    git(worktree, "commit", "-qam", "run change");
    writeFileSync(join(repo, "README.md"), "# main\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "main change");
    try {
      git(worktree, "merge", "main");
    } catch {
      // conflict: the merge is left in progress in the worktree
    }
    assert.ok(existsSync(join(worktree, ".git")));
    const dirs = ensurePrivateRunDirs(repo, "abort-test");
    const provider = createRecordingProvider({ sandboxPath: host.originalPath });
    try {
      const sandbox = await provider.open({ id: "abort-test", worktree, repo, home: dirs.home, tmpdir: dirs.tmpdir });
      const target = { repo, worktree, branch: "run/abort", id: "abort-test", sandboxed: true, sandbox };
      assert.equal(await mergeInProgress(target), true);
      assert.equal(mergeInProgressSync(target), true);
      await withEnv({ PATH: `${host.dir}${delimiter}${host.originalPath}` }, async () => {
        const before = provider.sandboxGitCalls.length;
        await abortMerge(target);
        const calls = provider.sandboxGitCalls.slice(before).map((args) => args.join(" "));
        assert.ok(calls.some((line) => line.endsWith("merge --abort")), "git merge --abort ran in the sandbox");
        assert.deepEqual(worktreeCalls(host.calls(), [worktree]), [], "no host git ran in the worktree");
      });
      assert.equal(mergeInProgressSync(target), false);
      assert.equal(await mergeInProgress(target), false);
    } finally {
      removePrivateRunDirs(repo, "abort-test");
    }
  });

  it("AutoPilot.unresolved commits pending changes in the sandbox and reads the ticket from the run branch", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-add.md": "# 01: Add\n\n**Status:** ready-for-agent\n\n- [ ] works\n",
    });
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [writingBackend(() => ({}))], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "Ticket", { task: "Ticket", ticket: ".scratch/feat/issues/01-add.md" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    // the ticket is resolved only in the worktree by hand, not committed yet
    writeFileSync(
      join(state.worktree, ".scratch/feat/issues/01-add.md"),
      "# 01: Add\n\n**Status:** resolved\n\n- [x] works\n",
    );
    const pilot = new AutoPilot(m);
    const unresolved = (pilot as unknown as { unresolved(run: RunState): Promise<string | undefined> }).unresolved.bind(pilot);
    const before = provider.sandboxGitCalls.length;
    assert.equal(await unresolved(state), undefined, "the ticket is resolved in what would be merged");
    const calls = provider.sandboxGitCalls.slice(before).map((args) => args.join(" "));
    assert.ok(calls.some((line) => line.includes("commit") && line.includes("changes before merge")), "pending changes were committed in the sandbox");
    assert.match(git(repo, "show", `refs/heads/${state.branch}:.scratch/feat/issues/01-add.md`), /\*\*Status:\*\* resolved/);
    await m.discard(state.id);
  });

  it("AutoPilot halts the pass with the error when pending changes cannot be committed before merging", async () => {
    const ticketPath = ".scratch/feat/issues/01-add.md";
    const repo = makeRepo({ [ticketPath]: "# 01: Add\n\n**Status:** ready-for-agent\n\n- [ ] works\n" });
    const provider = createRecordingProvider();
    let lockPath = "";
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, ticketPath), "# 01: Add\n\n**Status:** resolved\n\n- [x] works\n");
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      const worktreeGitDir = resolve(options.cwd, /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(options.cwd, ".git"), "utf8"))![1]!);
      lockPath = join(worktreeGitDir, "index.lock");
      writeFileSync(lockPath, "stale lock\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    const ended = pilot.get(pass.id)!;
    assert.equal(ended.status, "halted");
    assert.match(ended.reason ?? "", /Checking run .* before merging into auto\/feat-.* failed:.*index\.lock/);
    const runId = ended.current ?? ended.tickets[0]?.run;
    if (lockPath) rmSync(lockPath, { force: true });
    if (runId && m.get(runId)) await m.discard(runId);
  });

  it("deleting the autopilot pass branch after a sandboxed pass runs no merged reference-transaction hook", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-pass-hooks-")));
    roots.push(root);
    const ticketPath = ".scratch/feat/issues/01-add.md";
    const repo = makeRepo({ [ticketPath]: "# 01: Add\n\n**Status:** ready-for-agent\n\n- [ ] works\n" });
    git(repo, "config", "core.hooksPath", ".husky");
    const marker = join(root, "hook-ran");
    const hook = `#!/bin/sh\necho reference-transaction >> ${JSON.stringify(marker)}\n`;
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, ticketPath), "# 01: Add\n\n**Status:** resolved\n\n- [x] works\n");
      mkdirSync(join(options.cwd, ".husky"), { recursive: true });
      writeFileSync(join(options.cwd, ".husky", "reference-transaction"), hook);
      chmodSync(join(options.cwd, ".husky", "reference-transaction"), 0o755);
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    assert.equal(pilot.get(pass.id)!.status, "finished");
    assert.equal(existsSync(marker), false, "no hook ran while the run merged into the pass branch");
    await pilot.merge(pass.id);
    assert.equal(pilot.get(pass.id)!.closed, "merged");
    assert.equal(existsSync(marker), false, "no hook from the run ran when the pass merged or its branch was deleted");
    assert.equal(readFileSync(join(repo, "done.txt"), "utf8"), "done\n");
  });

  it("allows a filter listed in sandboxFilters and runs it normally on a sandboxed merge", async () => {
    const repo = makeRepo({
      ".board/config.json": JSON.stringify({ sandboxFilters: ["upper"] }),
      ".gitattributes": "*.txt filter=upper\n",
      "a.txt": "hello\n",
    });
    git(repo, "config", "filter.upper.clean", "tr a-z A-Z");
    git(repo, "config", "filter.upper.smudge", "tr A-Z a-z");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "store filtered content");
    assert.equal(git(repo, "show", ":a.txt"), "HELLO", "index stores the cleaned content");

    const provider = createRecordingProvider();
    const backend = writingBackend(() => ({ "a.txt": "world\n", "b.txt": "new\n" }));
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    assert.equal(await m.filterBlocker(), undefined);
    const state = await m.createRun(workflowPath(repo), "Filtered", { task: "Filtered" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.match(git(repo, "show", `${state.branch}:a.txt`), /^WORLD$/, "the run branch stores cleaned content");

    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "world\n", "the listed filter is smudged normally in the main worktree");
    assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "new\n");
    assert.equal(git(repo, "status", "--porcelain"), "", "the main checkout is clean after the merge");
  });

  it("allows plain git-lfs, git lfs and git-crypt filters without listing them", async () => {
    const repo = makeRepo();
    git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    git(repo, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git(repo, "config", "filter.lfs.process", "git-lfs filter-process");
    git(repo, "config", "merge.lfs.driver", "git-lfs merge-driver --ancestor %O --current %A --base %B --other %O --output %A");
    git(repo, "config", "filter.lfs2.clean", "git lfs clean -- %f");
    git(repo, "config", "filter.lfs2.smudge", "git lfs smudge -- %f");
    git(repo, "config", "filter.git-crypt.smudge", "git-crypt smudge --key-file=/tmp/key");
    git(repo, "config", "filter.git-crypt.clean", "git-crypt clean --key-file=/tmp/key");
    git(repo, "config", "diff.lfs.textconv", "git-lfs textconv %f");
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: provider });
    assert.equal(await m.filterBlocker(), undefined);
    const state = await m.createRun(workflowPath(repo), "Lfs", { task: "Lfs" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("refuses an unlisted git filter at the start and again before merge, update and delivery", async () => {
    const repo = makeRepo();
    git(repo, "config", "filter.evil.clean", "sh ./evil.sh");
    git(repo, "config", "merge.evil.driver", "sh ./evil.sh %O %A %B %A");
    git(repo, "config", "diff.evil.command", "sh ./evil.sh");
    git(repo, "config", "diff.evil.textconv", "sh ./evil.sh");
    git(repo, "config", "diff.external", "sh ./evil.sh");
    git(repo, "config", "filter.bad.clean", "git-lfs clean; sh ./evil.sh");
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: provider });
    const blocker = await m.sandboxBlocker();
    for (const key of ["filter.evil.clean", "merge.evil.driver", "diff.evil.command", "diff.evil.textconv", "diff.external", "filter.bad.clean"]) {
      assert.ok(blocker?.includes(key), `names ${key}`);
    }
    assert.match(blocker ?? "", /sandboxFilters/);
    assert.match(blocker ?? "", /\.board\/config\.json/);
    const worktreesBefore = git(repo, "worktree", "list");
    await assert.rejects(m.createRun(workflowPath(repo), "Blocked", { task: "Blocked" }), /filter\.evil\.clean[\s\S]*sandboxFilters/);
    assert.equal(m.list().length, 0);
    assert.equal(git(repo, "worktree", "list"), worktreesBefore, "no worktree was created");

    for (const section of ["filter.evil", "merge.evil", "diff.evil", "filter.bad"]) git(repo, "config", "--remove-section", section);
    git(repo, "config", "--unset-all", "diff.external");
    const state = await m.createRun(workflowPath(repo), "Filter", { task: "Filter" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);

    git(repo, "config", "filter.evil.clean", "sh ./evil.sh");
    await assert.rejects(m.merge(state.id), /filter\.evil\.clean[\s\S]*sandboxFilters/);
    assert.equal(existsSync(state.worktree), true, "merge changed nothing");
    assert.ok(git(repo, "branch", "--list", state.branch).includes(state.branch));
    assert.equal(existsSync(join(repo, "feature.txt")), false);
    await assert.rejects(m.update(state.id), /filter\.evil\.clean[\s\S]*sandboxFilters/);
    assert.equal(state.status, "succeeded", "update started nothing");
    await assert.rejects(m.deliver(state.id), /filter\.evil\.clean[\s\S]*sandboxFilters/);

    git(repo, "config", "--remove-section", "filter.evil");
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("refuses an unlisted filter that runs a repo script before merge and update, while the unchecked merge would run it", async () => {
    const repo = makeRepo({
      ".gitattributes": "z.txt filter=up\n",
      "up.sh": "#!/bin/sh\ncat\n",
      "z.txt": "hello\n",
    });
    const root = dirname(repo);
    const hostMarker = join(root, "host-ran");
    const sandboxMarker = join(root, "sandbox-ran");
    const script = `#!/bin/sh\nif [ -n "$AGENT_FAB_TEST_SANDBOX" ]; then echo up >> ${JSON.stringify(sandboxMarker)}; else echo up >> ${JSON.stringify(hostMarker)}; fi\ncat\n`;
    const provider = createRecordingProvider({ extraEnv: { AGENT_FAB_TEST_SANDBOX: "1" } });
    const backend = fakeBackend((options) => {
      // the filter is configured while the run is open, after the start check
      git(repo, "config", "filter.up.clean", "sh ./up.sh");
      git(repo, "config", "filter.up.smudge", "sh ./up.sh");
      writeFileSync(join(options.cwd, "up.sh"), script);
      writeFileSync(join(options.cwd, "z.txt"), "changed\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "Up", { task: "Up" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.ok(existsSync(sandboxMarker), "the filter ran inside the sandbox during the checkpoint");
    assert.equal(existsSync(hostMarker), false, "no host marker during the run");

    await assert.rejects(m.merge(state.id), /filter\.up\.clean[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused merge ran the script on the host");
    await assert.rejects(m.update(state.id), /filter\.up\.clean[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused update ran the script on the host");

    // Without the filter check, the same merge checkout writes the marker: the test can fail.
    await mergeRun(repo, state.branch, state.baseBranch, "agent-fab: control", { noHooks: true });
    assert.equal(existsSync(hostMarker), true, "without the check the merge would run the run's script");
    assert.equal(readFileSync(join(repo, "z.txt"), "utf8"), "changed\n");
    await m.discard(state.id);
  });

  it("refuses a base check with an unlisted merge driver before merge-tree runs it, while the unchecked base check would", async () => {
    const repo = makeRepo({
      ".gitattributes": "a.txt merge=drv\n",
      "a.txt": "base\n",
    });
    const root = dirname(repo);
    const hostMarker = join(root, "host-ran");
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      git(repo, "config", "merge.drv.driver", "sh %B");
      writeFileSync(join(options.cwd, "a.txt"), `#!/bin/sh\ntouch ${JSON.stringify(hostMarker)}\n`);
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "MergeDriver", { task: "MergeDriver" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    writeFileSync(join(repo, "a.txt"), "main change\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "main moves a.txt");
    assert.equal(existsSync(hostMarker), false);

    assert.match((await m.filterBlocker()) ?? "", /merge\.drv\.driver[\s\S]*sandboxFilters/);
    await assert.rejects(m.needsUpdate(state.id), /merge\.drv\.driver[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused base check ran the merge driver on the host");
    await m.refreshBaseStatus();
    assert.equal(existsSync(hostMarker), false, "the background base check ran the merge driver on the host");
    assert.equal(state.baseStatus, undefined);

    // Without the check, the same base check runs the merge driver from the run branch.
    const status = await baseStatus(repo, state.baseBranch, state.branch);
    assert.equal(status.behind, 1);
    assert.equal(existsSync(hostMarker), true, "without the check merge-tree would run the merge driver");
    await m.discard(state.id);
  });

  it("keeps diff programs from running in host change checks before a delivery", async () => {
    const repo = makeRepo({
      ".gitattributes": "*.sh diff=evil\n",
      "x.sh": "#!/bin/sh\necho base >/dev/null\n",
    });
    const root = dirname(repo);
    const hostMarker = join(root, "host-ran");
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      git(repo, "config", "diff.evil.textconv", "sh");
      writeFileSync(join(options.cwd, "x.sh"), `#!/bin/sh\ntouch ${JSON.stringify(hostMarker)}\n`);
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const state = await m.createRun(workflowPath(repo), "DiffProgram", { task: "DiffProgram" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(existsSync(hostMarker), false, "no diff program ran during the run or its diff size");
    assert.match((await m.filterBlocker()) ?? "", /diff\.evil\.textconv[\s\S]*sandboxFilters/);

    const target = { repo, worktree: state.worktree, branch: state.branch, id: state.id, sandboxed: true };
    assert.equal(await hasCommittedChanges(target, state.baseBranch), true);
    assert.equal(hasCommittedChangesSync(target, state.baseBranch), true);
    assert.ok((await diffStat(target, state.baseBranch, { commitPending: false })).files >= 1);
    assert.equal(existsSync(hostMarker), false, "the sandboxed host diff checks ran the textconv program");
    await assert.rejects(m.deliver(state.id), /diff\.evil\.textconv[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused delivery ran the textconv program on the host");

    // Without --no-textconv the same host diff executes the run's script as the textconv program.
    const mergeBase = git(repo, "merge-base", state.baseBranch, state.branch);
    try {
      git(repo, "diff", "--quiet", mergeBase, state.branch);
    } catch {
      // differences exit 1
    }
    assert.equal(existsSync(hostMarker), true, "without --no-textconv the host diff would run the textconv program");
    await m.discard(state.id);
  });

  it("keeps the busy flag while update checks filters, so a concurrent update is refused", async () => {
    const repo = makeRepo();
    const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: createRecordingProvider() });
    const state = await m.createRun(workflowPath(repo), "Busy", { task: "Busy" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);

    let resolveFilter: (why: string | undefined) => void = () => {};
    const gate = new Promise<string | undefined>((resolve) => {
      resolveFilter = resolve;
    });
    let filterCalls = 0;
    m.filterBlocker = () => {
      filterCalls++;
      return gate;
    };
    const historyBefore = state.history.length;
    const first = m.update(state.id);
    const second = m.update(state.id);
    resolveFilter("stop at filter");
    await assert.rejects(first, /stop at filter/);
    await assert.rejects(second, /The run is busy with an update; wait until that is done and try again/);
    assert.equal(filterCalls, 1, "only the first action checked filters");
    assert.equal(m.get(state.id)!.state.status, "succeeded");
    assert.equal(state.history.length, historyBefore, "no update runner started");
  });

  it("refuses when the repo's git configuration for filters cannot be read", async () => {
    const repo = makeRepo();
    const provider = createRecordingProvider();
    const m = manager({ repo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: provider });
    writeFileSync(join(repo, ".git", "config"), "[[[ not a valid git config\n");
    const message = await m.sandboxBlocker();
    assert.match(message ?? "", /Could not read the repo's git configuration/);
    await assert.rejects(m.createRun(workflowPath(repo), "Broken", { task: "Broken" }), /Could not read the repo's git configuration/);
    assert.equal(m.list().length, 0);

    const secondRepo = makeRepo();
    const second = manager({ repo: secondRepo, backends: [writingBackend(() => ({ "feature.txt": "new\n" }))], sandboxProvider: createRecordingProvider() });
    const state = await second.createRun(workflowPath(secondRepo), "BrokenLater", { task: "BrokenLater" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    writeFileSync(join(secondRepo, ".git", "config"), "[[[ not a valid git config\n");
    await assert.rejects(second.merge(state.id), /Could not read the repo's git configuration/);
    assert.equal(existsSync(state.worktree), true);
  });

  it("refuses the next pass worktree when the repo gains an unlisted filter", async () => {
    const ticket = (number: string, title: string) => `# ${number}: ${title}\n\n**Status:** ready-for-agent\n\n- [ ] works\n`;
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B"),
    });
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      const first = options.sessionName.startsWith("agent-fab · 01");
      const ticketPath = first ? ".scratch/feat/issues/01-a.md" : ".scratch/feat/issues/02-b.md";
      const text = ticket(first ? "01" : "02", first ? "A" : "B").replace("ready-for-agent", "resolved");
      writeFileSync(join(options.cwd, ticketPath), text);
      writeFileSync(join(options.cwd, `done-${first ? "01" : "02"}.txt`), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    let blocked = false;
    pilot.subscribe(() => {
      const pass = pilot.list()[0];
      if (!blocked && pass?.tickets.some((t) => t.result === "merged")) {
        blocked = true;
        git(repo, "config", "filter.evil.clean", "sh ./evil.sh");
      }
    });
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    const ended = pilot.get(pass.id)!;
    assert.equal(ended.status, "halted");
    assert.match(ended.reason ?? "", /filter\.evil\.clean[\s\S]*sandboxFilters/);
    assert.equal(m.list().length, 0, "no second run started");
    assert.equal(git(repo, "worktree", "list").trim().split("\n").length, 1, "no second worktree was created");
  });

  it("refuses a sandboxed pass merge and delivery when an unlisted filter appears, while the unchecked merge would run it", async () => {
    const ticketPath = ".scratch/feat/issues/01-a.md";
    const repo = makeRepo({
      [ticketPath]: "# 01: A\n\n**Status:** ready-for-agent\n\n- [ ] works\n",
      ".gitattributes": "z.txt filter=up\n",
      "up.sh": "#!/bin/sh\ncat\n",
      "z.txt": "hello\n",
    });
    const root = dirname(repo);
    const hostMarker = join(root, "host-ran");
    const script = `#!/bin/sh\nif [ -n "$AGENT_FAB_TEST_SANDBOX" ]; then echo up >> ${JSON.stringify(join(root, "sandbox-ran"))}; else echo up >> ${JSON.stringify(hostMarker)}; fi\ncat\n`;
    const provider = createRecordingProvider({ extraEnv: { AGENT_FAB_TEST_SANDBOX: "1" } });
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, ticketPath), "# 01: A\n\n**Status:** resolved\n\n- [x] works\n");
      writeFileSync(join(options.cwd, "up.sh"), script);
      writeFileSync(join(options.cwd, "z.txt"), "changed\n");
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    assert.equal(pilot.get(pass.id)!.status, "finished");
    git(repo, "config", "filter.up.clean", "sh ./up.sh");
    git(repo, "config", "filter.up.smudge", "sh ./up.sh");
    await assert.rejects(pilot.merge(pass.id), /filter\.up\.clean[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused pass merge ran the script on the host");
    await assert.rejects(pilot.deliver(pass.id), /filter\.up\.clean[\s\S]*sandboxFilters/);
    assert.equal(existsSync(hostMarker), false, "the refused pass delivery ran the script on the host");
    assert.equal(pilot.get(pass.id)!.closed, undefined);
    assert.ok(git(repo, "branch", "--list", pass.branch).includes(pass.branch));

    // Without the filter check, the same pass merge checkout writes the marker: the test can fail.
    await mergeRun(repo, pass.branch, pass.from, "agent-fab: control", { noHooks: true });
    assert.equal(existsSync(hostMarker), true, "without the check the pass merge would run the run's script");
    assert.equal(readFileSync(join(repo, "z.txt"), "utf8"), "changed\n");
  });

  it("runs no hook on the host when a pass checks out the pass branch for the next ticket", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-pass-checkout-")));
    roots.push(root);
    const ticket = (number: string, title: string) => `# ${number}: ${title}\n\n**Status:** ready-for-agent\n\n- [ ] works\n`;
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B"),
    });
    git(repo, "config", "core.hooksPath", ".husky");
    const marker = join(root, "hook-ran");
    const hook = `#!/bin/sh\necho post-checkout >> ${JSON.stringify(marker)}\n`;
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      const first = options.sessionName.startsWith("agent-fab · 01");
      const ticketPath = first ? ".scratch/feat/issues/01-a.md" : ".scratch/feat/issues/02-b.md";
      const text = ticket(first ? "01" : "02", first ? "A" : "B").replace("ready-for-agent", "resolved");
      writeFileSync(join(options.cwd, ticketPath), text);
      mkdirSync(join(options.cwd, ".husky"), { recursive: true });
      writeFileSync(join(options.cwd, ".husky", "post-checkout"), hook);
      chmodSync(join(options.cwd, ".husky", "post-checkout"), 0o755);
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    assert.equal(pilot.get(pass.id)!.status, "finished", pilot.get(pass.id)!.reason);
    assert.equal(existsSync(marker), false, "no hook from the pass branch ran when the next worktree was checked out");
    assert.equal(pilot.get(pass.id)!.tickets.filter((t) => t.result === "merged").length, 2);
  });

  it("runs no hook on the host when delivering a pass with sandboxed runs", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-pass-deliver-")));
    roots.push(root);
    const ticketPath = ".scratch/feat/issues/01-a.md";
    const repo = makeRepo({ [ticketPath]: "# 01: A\n\n**Status:** ready-for-agent\n\n- [ ] works\n" });
    git(repo, "config", "core.hooksPath", ".husky");
    const origin = join(root, "origin.git");
    git(root, "init", "-q", "--bare", origin);
    git(repo, "remote", "add", "origin", origin);
    const marker = join(root, "hook-ran");
    const hook = (name: string) => `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`;
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, ticketPath), "# 01: A\n\n**Status:** resolved\n\n- [x] works\n");
      mkdirSync(join(options.cwd, ".husky"), { recursive: true });
      writeFileSync(join(options.cwd, ".husky", "post-checkout"), hook("post-checkout"));
      writeFileSync(join(options.cwd, ".husky", "pre-push"), hook("pre-push"));
      chmodSync(join(options.cwd, ".husky", "post-checkout"), 0o755);
      chmodSync(join(options.cwd, ".husky", "pre-push"), 0o755);
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    assert.equal(pilot.get(pass.id)!.status, "finished");
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$1 $2" in\n  "auth status") exit 0 ;;\n  "pr list") echo "[]" ;;\n  "pr create") echo "https://github.com/o/app/pull/9" ;;\nesac\n`,
      { mode: 0o755 },
    );
    assert.equal(existsSync(marker), false, "no hook ran while the pass branch was built");
    await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, AGENT_FAB_FORGE: "github" }, async () => {
      await pilot.deliver(pass.id);
    });
    assert.equal(pilot.get(pass.id)!.closed, "delivered");
    assert.equal(existsSync(marker), false, "no hook ran when the pass checked out the branch or pushed");
    assert.equal(git(repo, "branch", "--list", pass.branch), "");
  });

  it("merges a sandboxed run through the pass when its worktree was removed by hand", async () => {
    const ticketPath = ".scratch/feat/issues/01-add.md";
    const repo = makeRepo({ [ticketPath]: "# 01: Add\n\n**Status:** ready-for-agent\n\n- [ ] works\n" });
    const provider = createRecordingProvider();
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, ticketPath), "# 01: Add\n\n**Status:** resolved\n\n- [x] works\n");
      writeFileSync(join(options.cwd, "done.txt"), "done\n");
      return { text: "done", aborted: false };
    });
    const m = manager({ repo, backends: [backend], sandboxProvider: provider });
    const pilot = new AutoPilot(m);
    let removed = false;
    let runId = "";
    m.subscribe(() => {
      const run = m.list().find((r) => r.inputs.ticket === ticketPath);
      if (run && run.status === "succeeded" && !removed) {
        removed = true;
        runId = run.id;
        rmSync(run.worktree, { recursive: true, force: true });
      }
      pilot.poke();
    });
    const pass = await pilot.start("feat");
    await waitFor(() => pilot.get(pass.id)?.status !== "running");
    const ended = pilot.get(pass.id)!;
    assert.equal(ended.status, "finished", ended.reason);
    assert.equal(ended.tickets[0]?.result, "merged");
    assert.ok(removed, "the worktree was removed before the pass checked the ticket");
    assert.equal(existsSync(join(repo, "done.txt")), false, "not merged into main yet");
    const saved = ended.tickets[0]!.run!;
    runId = saved;
    assert.ok(provider.removed.includes(runId), "merging the run removed its sandbox");
    assert.equal(existsSync(join(repo, ".board", "sandboxes", runId)), false, "the private home is gone");
    await pilot.merge(pass.id);
    assert.equal(pilot.get(pass.id)!.closed, "merged");
    assert.equal(readFileSync(join(repo, "done.txt"), "utf8"), "done\n");
  });

});

describe("git with none stays as it is today", () => {
  it("keeps none as it is today: host git works in the worktree and diff does not commit pending changes", async () => {
    const repo = makeRepo();
    const host = hostGitLog(dirname(repo));
    const provider = createRecordingProvider({ sandboxPath: host.originalPath });
    await withEnv({ PATH: `${host.dir}${delimiter}${host.originalPath}` }, async () => {
      const m = manager({ repo, sandbox: "none", backends: [writingBackend(() => ({ "feature.txt": "new\n" }))] });
      const state = await m.createRun(workflowPath(repo), "None", { task: "None" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      assert.ok(worktreeCalls(host.calls(), [state.worktree]).length > 0, "none runs git in the worktree on the host");
      writeFileSync(join(state.worktree, "README.md"), "# changed by hand\n");
      const headBefore = git(repo, "rev-parse", `refs/heads/${state.branch}`);
      const patch = await m.diff(state.id);
      assert.match(patch, /changed by hand/);
      assert.equal(git(repo, "rev-parse", `refs/heads/${state.branch}`), headBefore, "none diff does not commit pending changes");
      assert.equal(provider.opened.length, 0, "none opens no provider sandbox");
    });
  });
});
