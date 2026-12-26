import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { DaemonVersionError, RemoteBoard } from "../src/control/remote-board.ts";
import { startControlServer } from "../src/control/server.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { CURRENT, VERSION, formatVersion, type VersionInfo } from "../src/version.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const daemons: Daemon[] = [];
after(async () => {
  for (const d of daemons) await d.stop("test end");
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(d);
  return d;
}

const GATE_WORKFLOW = `digraph Gate {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  work [prompt="Work on it"]
  approve [shape=hexagon, label="Accept plan?"]
  start -> work -> approve
  approve -> exit [label="[A] Accept"]
}`;

/** pi that streams a little text and is done */
const executors = (): Executors => ({
  async openSession(options) {
    return {
      async prompt() {
        for (const part of ["Reading ", "the ", "code"]) options.onLog({ kind: "text", text: part, append: true });
        return { text: "done", aborted: false };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async close() {},
    };
  },
  async runCommand() {
    return { exitCode: 0, output: "", timedOut: false };
  },
});

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * A daemon for a repo with the gate workflow, on a socket of its own: by default no git and the
 * fake pi above; with repo, a later daemon of the same repo (it loads the saved runs)
 */
async function daemon(options: { idleMs?: number; executors?: () => Executors; repo?: string; version?: VersionInfo } = {}) {
  const repo = options.repo ?? tempDir("agent-fab-daemon-");
  const dir = tempDir("agent-fab-sock-");
  const workflow = join(repo, "gate.dot");
  writeFileSync(workflow, GATE_WORKFLOW);
  const manager = new RunManager({ repo, noGit: true, executors: options.executors ?? executors });
  const d = await startDaemon({ repo, manager, socket: socketPath(repo, dir), idleMs: options.idleMs ?? 0, log: () => {}, ...(options.version ? { version: options.version } : {}) });
  daemons.push(d);
  return { d, manager, workflow, path: d.control.path };
}

/** pi that works until released (or aborted), recording what it is told meanwhile */
function heldPi() {
  const told: string[] = [];
  let release = () => {};
  const executors = (): Executors => ({
    async openSession() {
      let finish: (aborted: boolean) => void = () => {};
      return {
        prompt: () =>
          new Promise((resolve) => {
            finish = (aborted) => resolve({ text: aborted ? "" : "done", aborted });
            release = () => finish(false);
          }),
        async steer(text) {
          told.push(`steer: ${text}`);
        },
        async followUp(text) {
          told.push(`followUp: ${text}`);
        },
        async abort() {
          finish(true);
        },
        async close() {},
      };
    },
    async runCommand() {
      return { exitCode: 0, output: "", timedOut: false };
    },
  });
  return { executors, told, release: () => release() };
}

describe("daemon and RemoteBoard", () => {
  it("mirrors the runs, takes actions and streams the log of a watched run", async () => {
    const { manager, workflow, path } = await daemon();
    const board = await RemoteBoard.connect(path, { version: CURRENT });
    try {
      assert.equal(board.info.daemon, true);
      const state = await board.createRun(workflow, "Add rate limiting", { task: "Add rate limiting" });
      await waitFor(() => board.get(state.id)?.state.status === "waiting");
      assert.equal(board.get(state.id)?.state.pending?.title, "Accept plan?");
      assert.deepEqual(board.list().map((s) => s.id), manager.list().map((s) => s.id));

      // checks that look at the run answer from the daemon
      assert.equal(await board.mergeBlocker(state.id), "The run is still active");
      assert.equal(await board.setBudget(state.id, "45m"), 45 * 60_000);
      await waitFor(() => board.get(state.id)?.state.budgetMs === 45 * 60_000);
      assert.equal(board.mergeTarget(state.id)?.ref, state.branch);

      // the log arrives only while watched
      assert.deepEqual(board.get(state.id)?.log, []);
      const stop = board.watch(state.id);
      const daemonLog = () => manager.get(state.id)!.log.map((e) => e.text).join("|");
      await waitFor(() => board.get(state.id)!.log.length > 0 && board.get(state.id)!.log.map((e) => e.text).join("|") === daemonLog());
      assert.match(daemonLog(), /Reading the code/);
      stop();

      assert.equal(await board.answer(state.id, { value: board.get(state.id)!.state.pending!.options[0]!.value }), true);
      await waitFor(() => board.get(state.id)?.state.status === "succeeded");
    } finally {
      board.close();
    }
  });

  it("loads an intact run next to a broken one, names the broken file in the log and reports it to the board", async () => {
    const repo = tempDir("agent-fab-daemon-");
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    const saved = { id: "abc", status: "waiting", history: [{ status: "waiting" }], pending: { id: "q" }, stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(repo, ".board", "runs", "abc.json"), JSON.stringify(saved));
    writeFileSync(join(repo, ".board", "runs", "broken.json"), "{");
    const logs: string[] = [];
    const d = await startDaemon({ repo, socket: socketPath(repo, tempDir("agent-fab-sock-")), idleMs: 0, log: (m) => logs.push(m) });
    daemons.push(d);
    const board = await RemoteBoard.connect(d.control.path);
    try {
      assert.deepEqual(board.list().map((s) => s.id), ["abc"]);
      assert.deepEqual(board.unreadableRuns().map((u) => u.file), ["broken.json"]);
      assert.ok(logs.some((l) => /broken\.json/.test(l) && /Unexpected end of JSON input|JSON/.test(l)), logs.join("\n"));
    } finally {
      board.close();
    }
  });

  it("keeps the runs going when the board disconnects", async () => {
    const { d, manager, workflow, path } = await daemon();
    const first = await RemoteBoard.connect(path);
    const state = await first.createRun(workflow, "Keep going", { task: "Keep going" });
    await waitFor(() => first.get(state.id)?.state.status === "waiting");
    first.close();
    await waitFor(() => d.control.boardClients === 0);
    assert.equal(manager.get(state.id)?.state.status, "waiting");

    const second = await RemoteBoard.connect(path);
    try {
      assert.equal(second.get(state.id)?.state.status, "waiting");
      assert.ok(await second.answer(state.id, { value: second.get(state.id)!.state.pending!.options[0]!.value }));
      await waitFor(() => second.get(state.id)?.state.status === "succeeded");
    } finally {
      second.close();
    }
  });

  it("steers a working run, asks it to stop and cancels it", async () => {
    const pi = heldPi();
    const { workflow, path } = await daemon({ executors: pi.executors });
    const board = await RemoteBoard.connect(path);
    try {
      const { id } = await board.createRun(workflow, "Steer me", { task: "Steer me" });
      await waitFor(() => board.canSteer(id));
      // steer is the default mode; the text and the mode arrive in that order
      assert.equal(await board.steer(id, "Focus on the tests"), true);
      assert.equal(await board.steer(id, "Then the docs", "followUp"), true);
      assert.deepEqual(pi.told, ["steer: Focus on the tests", "followUp: Then the docs"]);

      assert.equal(await board.requestStop(id), true);
      await waitFor(() => board.get(id)?.state.stopRequested === true);
      // an active run is neither discarded nor resumed: the manager's message comes back
      await assert.rejects(board.discard(id), /Cancel active runs first/);
      assert.equal(await board.resumeBlocker(id), "Only interrupted or cancelled runs can be resumed");

      await board.cancel(id);
      await waitFor(() => board.get(id)?.state.status === "cancelled" && !board.canSteer(id));
      assert.equal(await board.requestStop(id), false);
    } finally {
      board.close();
    }
  });

  it("resumes a cancelled run, and an interrupted one after the daemon restarted", async () => {
    const pi = heldPi();
    const { workflow, path, manager } = await daemon({ executors: pi.executors });
    const board = await RemoteBoard.connect(path);
    const { id } = await board.createRun(workflow, "Resume me", { task: "Resume me" });
    await waitFor(() => board.canSteer(id));
    await board.cancel(id);
    await waitFor(() => board.get(id)?.state.status === "cancelled");
    // null over the socket is undefined again: no blocker
    assert.equal(await board.resumeBlocker(id), undefined);
    assert.deepEqual(await board.resumable(), [], "only interrupted runs are offered on start");
    await board.resume(id);
    await waitFor(() => board.get(id)?.state.status === "running" && board.canSteer(id));
    await assert.rejects(board.resume("nope"), /Run not found/);

    // stopping the daemon interrupts the run; the next daemon offers it and resumes it
    await board.shutdown();
    const again = heldPi();
    const second = await daemon({ repo: manager.repo, executors: again.executors });
    const next = await RemoteBoard.connect(second.path);
    try {
      const resumable = await next.resumable();
      assert.deepEqual(resumable.map((s) => [s.id, s.status, s.title, s.inputs.task]), [[id, "interrupted", "Resume me", "Resume me"]]);
      assert.equal(await next.resumeBlocker(id), undefined);
      await next.resume(id);
      await waitFor(() => next.canSteer(id));
      again.release();
      await waitFor(() => next.get(id)?.state.status === "waiting");
      assert.equal(next.get(id)?.state.pending?.title, "Accept plan?");
    } finally {
      next.close();
    }
  });

  it("refuses unknown calls, other versions and servers that are not a daemon", async () => {
    const { path } = await daemon();
    const client = await BoardClient.connect(path);
    try {
      await assert.rejects(client.request("call", { name: "shutdown", args: [] }), /Unknown board call: shutdown/);
      await assert.rejects(client.request("call", { name: "lock" }), /Unknown board call/);
    } finally {
      client.close();
    }
    await assert.rejects(RemoteBoard.connect(path, { version: "0.0.1" }), (err) => err instanceof DaemonVersionError && /agent-fab stop/.test(err.message));

    const repo = tempDir("agent-fab-tui-");
    const server = await startControlServer(new RunManager({ repo, noGit: true, executors }), { path: socketPath(repo, tempDir("agent-fab-sock-")) });
    try {
      await assert.rejects(RemoteBoard.connect(server.path), /subscribe_board is only served by agent-fab serve/);
      const raw = await BoardClient.connect(server.path);
      await assert.rejects(raw.request("subscribe_board"), /only served by agent-fab serve/);
      raw.close();
    } finally {
      await server.close();
    }
  });

  it("refuses a daemon of the same version but another commit, unless one side has no commit or runs from sources", async () => {
    const remoteCommit = "aaaaaaa";
    const localCommit = "bbbbbbb";
    const { path } = await daemon({ version: { version: VERSION, commit: remoteCommit } });
    const same = await RemoteBoard.connect(path, { version: { version: VERSION, commit: remoteCommit } });
    same.close();
    const refused = RemoteBoard.connect(path, { version: { version: VERSION, commit: localCommit } });
    await assert.rejects(
      refused,
      (err: Error) =>
        err instanceof DaemonVersionError &&
        err.message.includes(formatVersion(VERSION, remoteCommit)) &&
        err.message.includes(formatVersion(VERSION, localCommit)) &&
        /agent-fab stop/.test(err.message),
    );
    const localSource = await RemoteBoard.connect(path, { version: { version: VERSION, commit: localCommit, sources: true } });
    localSource.close();
    const remoteSource = await daemon({ version: { version: VERSION, commit: remoteCommit, sources: true } });
    const toSource = await RemoteBoard.connect(remoteSource.path, { version: { version: VERSION, commit: localCommit } });
    toSource.close();
    const release = await daemon({ version: { version: VERSION } });
    const toRelease = await RemoteBoard.connect(release.path, { version: { version: VERSION, commit: localCommit } });
    toRelease.close();
  });

  it("stops on request: active runs are saved as interrupted, the lock and socket are gone", async () => {
    const { d, manager, workflow, path } = await daemon();
    const board = await RemoteBoard.connect(path);
    const state = await board.createRun(workflow, "Stop me", { task: "Stop me" });
    await waitFor(() => board.get(state.id)?.state.status === "waiting");
    await board.shutdown();
    await d.stopped;
    // as saved for the next start (the cancelled runner may still change the state in memory)
    const saved = JSON.parse(readFileSync(join(manager.repo, ".board", "runs", `${state.id}.json`), "utf8")) as { status: string };
    assert.equal(saved.status, "interrupted");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(join(manager.repo, ".board", "lock")), false);
  });

  it("stops by itself when idle, but not while a board is connected", async () => {
    const { d, path } = await daemon({ idleMs: 60 });
    const board = await RemoteBoard.connect(path);
    let stopped = false;
    void d.stopped.then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(stopped, false);
    board.close();
    await waitFor(() => stopped, 2000);
  });
});

const MINI_WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

/** Update: merge in the base, nothing to resolve in these tests */
const UPDATE_WORKFLOW = `digraph Update {
  graph [goal="Up to date with {{ inputs.base }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  merge_base [script="git merge --no-edit \\"$AGENT_FAB_BASE_BRANCH\\""]
  start -> merge_base
  merge_base -> exit [condition="outcome=succeeded"]
}`;

const PR_URL = "https://github.com/o/r/pull/5";

/** Delivery: "opens" a pull request without a forge */
const DELIVER_WORKFLOW = `digraph Deliver {
  start [shape=Mdiamond]
  exit [shape=Msquare]
  pr [script="echo '{\\"outcome\\":\\"succeeded\\",\\"context_updates\\":{\\"pr_url\\":\\"${PR_URL}\\"}}'", output_schema="routing"]
  start -> pr
  pr -> exit [condition="outcome=succeeded"]
}`;

/** Fake pi for git runs: writes <title>.txt into the worktree; checkpoints commit it */
const gitExecutors = (run: RunState): Executors => ({
  async openSession(options) {
    return {
      async prompt() {
        writeFileSync(join(options.cwd, `${run.title}.txt`), `${run.title}\n`);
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
});

/** A daemon for a git repo with the mini workflow, its own update and delivery */
async function gitDaemon() {
  const repo = join(tempDir("agent-fab-git-"), "app");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const lib = join(repo, ".board", "workflows", "lib");
  mkdirSync(lib, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "# app\n");
  writeFileSync(join(repo, ".board", "workflows", "mini.dot"), MINI_WORKFLOW);
  writeFileSync(join(lib, "update.dot"), UPDATE_WORKFLOW);
  writeFileSync(join(lib, "deliver-pr.dot"), DELIVER_WORKFLOW);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const manager = new RunManager({ repo, executors: gitExecutors });
  const d = await startDaemon({ repo, manager, socket: socketPath(repo, tempDir("agent-fab-sock-")), idleMs: 0, log: () => {} });
  daemons.push(d);
  const board = await RemoteBoard.connect(d.control.path);
  const workflow = join(repo, ".board", "workflows", "mini.dot");
  /** Start runs and wait until they succeeded */
  const runs = async (...titles: string[]) => {
    const states = await Promise.all(titles.map((t) => board.createRun(workflow, t, { task: t })));
    for (const s of states) await succeeded(s.id);
    return states;
  };
  /** Wait until a run (or its update or delivery) finished, and check it succeeded */
  const succeeded = async (id: string, done: (s: RunState) => boolean = () => true) => {
    const state = () => board.get(id)?.state;
    await waitFor(() => ["succeeded", "failed", "cancelled"].includes(state()?.status ?? "") && done(state()!), 15_000);
    assert.equal(state()?.status, "succeeded", state()?.error ?? "");
  };
  const saved = (id: string) => JSON.parse(readFileSync(join(repo, ".board", "runs", `${id}.json`), "utf8")) as RunState;
  return { repo, git, board, runs, succeeded, saved };
}

describe("RemoteBoard with git", () => {
  it("diffs, merges and discards runs", { timeout: 30_000 }, async () => {
    const { repo, git, board, runs, saved } = await gitDaemon();
    try {
      const [alpha, beta, gamma] = await runs("alpha", "beta", "gamma");
      const diff = await board.diff(alpha!.id);
      assert.match(diff, /alpha\.txt/);
      assert.match(diff, /^\+alpha$/m);
      assert.equal(await board.diff("nope"), "");

      // up to date and successful: m merges right away
      assert.equal(await board.needsUpdate(alpha!.id), undefined);
      assert.equal(await board.mergeBlocker(alpha!.id), undefined);
      await board.merge(alpha!.id);
      await waitFor(() => board.get(alpha!.id) === undefined);
      assert.equal(readFileSync(join(repo, "alpha.txt"), "utf8"), "alpha\n");
      assert.ok(!existsSync(alpha!.worktree), "the worktree is removed");
      assert.equal(git("branch", "--list", alpha!.branch).trim(), "", "the run branch is deleted");
      assert.equal(saved(alpha!.id).closed, "merged");
      await assert.rejects(board.merge(alpha!.id), /Run not found/);

      // the others are behind main now, without conflicts: the object survives JSON
      const behind = await board.needsUpdate(beta!.id);
      assert.ok(behind && behind.behind > 0, JSON.stringify(behind));
      assert.deepEqual(behind.conflicts, []);

      // discard as discarded (the default) and as delivered
      await board.discard(beta!.id);
      await board.discard(gamma!.id, "delivered");
      await waitFor(() => board.list().length === 0);
      for (const s of [beta!, gamma!]) {
        assert.ok(!existsSync(s.worktree), `worktree of ${s.title} is removed`);
        assert.equal(git("branch", "--list", s.branch).trim(), "", `branch of ${s.title} is deleted`);
      }
      assert.equal(saved(beta!.id).closed, "discarded");
      assert.equal(saved(gamma!.id).closed, "delivered");
      assert.ok(!existsSync(join(repo, "beta.txt")), "a discarded run is not merged");
    } finally {
      board.close();
    }
  });

  it("updates a run that is behind, delivers it as a pull request, then finishes it", { timeout: 30_000 }, async () => {
    const { repo, board, runs, succeeded, saved } = await gitDaemon();
    try {
      const [alpha, beta] = await runs("alpha", "beta");
      await board.merge(alpha!.id);
      await waitFor(() => board.get(alpha!.id) === undefined);

      // u: the update merges main into the run
      assert.ok(await board.needsUpdate(beta!.id));
      assert.equal(await board.updateBlocker(beta!.id), undefined);
      await board.update(beta!.id);
      await succeeded(beta!.id, (s) => s.history.some((h) => h.nodeId === "update/merge_base"));
      assert.equal(await board.needsUpdate(beta!.id), undefined);
      assert.ok(existsSync(join(beta!.worktree, "alpha.txt")), "main's change is in the run");

      // p: the delivery opens a request; then merging and updating are refused
      assert.equal(await board.deliverBlocker(beta!.id), undefined);
      await board.deliver(beta!.id);
      await succeeded(beta!.id, (s) => s.context.pr_url === PR_URL);
      assert.match((await board.mergeBlocker(beta!.id)) ?? "", /delivered as a pull\/merge request \(https:\/\/github\.com\/o\/r\/pull\/5\)/);
      assert.match((await board.updateBlocker(beta!.id)) ?? "", /update it there/);
      assert.match((await board.deliverBlocker(beta!.id)) ?? "", /already delivered/);
      await assert.rejects(board.deliver(beta!.id), /already delivered/);
      await assert.rejects(board.update(beta!.id), /update it there/);

      // d: the request was merged on the forge; the run is finished as delivered
      await board.discard(beta!.id, "delivered");
      await waitFor(() => board.get(beta!.id) === undefined);
      assert.ok(!existsSync(beta!.worktree));
      assert.equal(saved(beta!.id).closed, "delivered");
      assert.ok(!existsSync(join(repo, "beta.txt")), "a delivered run is not merged locally");
    } finally {
      board.close();
    }
  });
});

describe("agent-fab serve, status and stop", () => {
  it("serves a git repo until agent-fab stop", { timeout: 30_000 }, async () => {
    const repo = tempDir("agent-fab-serve-");
    const sockets = tempDir("agent-fab-sock-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const env = { ...process.env, AGENT_FAB_SOCKET_DIR: sockets, AGENT_FAB_IDLE_MINUTES: "0" };
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const child = spawn(process.execPath, [bin, "serve", repo, "--pi", "false"], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await waitFor(() => /serving /.test(stderr), 15_000);

    const status = execFileSync(process.execPath, [bin, "status", repo], { env, encoding: "utf8" });
    const label = formatVersion(CURRENT.version, CURRENT.commit).replace(/[().+]/g, "\\$&");
    assert.match(status, new RegExp(`agent-fab ${label} daemon for .*PID ${child.pid}`));
    assert.match(status, /no runs/);

    execFileSync(process.execPath, [bin, "stop", repo], { env, stdio: "ignore" });
    assert.equal(await exited, 0);
    assert.match(stderr, /stopping: agent-fab stop/);
    assert.equal(existsSync(socketPath(repo, sockets)), false);
    assert.throws(() => execFileSync(process.execPath, [bin, "status", repo], { env, stdio: "pipe" }), /No agent-fab daemon runs/);
  });
});
