// Choosing the sandbox of a repo: .board/config.json `sandbox`, the run state's provider, the
// unavailable-provider message on every start path, the detail view and the header.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot } from "../src/board/auto.ts";
import { Backlog } from "../src/board/backlog.ts";
import { type BoardConfig, readBoardConfig, writeBoardConfig } from "../src/board/config.ts";
import { RunManager } from "../src/board/manager.ts";
import { readSavedRun } from "../src/board/saved-runs.ts";
import { runBoardTool } from "../src/control/board-tools.ts";
import { BoardClient } from "../src/control/client.ts";
import { summarizeRun, socketPath } from "../src/control/protocol.ts";
import { startControlServer } from "../src/control/server.ts";
import { parseCli, runCli } from "../src/cli.ts";
import { createRunState, sandboxOf } from "../src/engine/state.ts";
import type { AgentBackend, Executors, LlmResult, RunState } from "../src/engine/types.ts";
import { noneProvider, removePrivateRunDirs, type Sandbox, type SandboxProvider } from "../src/exec/sandbox.ts";
import { BoardApp } from "../src/tui/app.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { renderHeader } from "../src/tui/header.ts";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const managers: RunManager[] = [];
after(async () => {
  const privateRuns = managers.flatMap((m) => m.list().map((run) => ({ repo: m.repo, id: run.id })));
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateRuns) removePrivateRunDirs(repo, id);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const strip = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const TICKET_WORKFLOW = `digraph ImplementTicket {
  graph [goal="{{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  start -> implement -> exit
}`;

const PR_URL = "https://github.com/o/r/pull/7";
const DELIVER_WORKFLOW = `digraph Deliver {
  start [shape=Mdiamond]
  exit [shape=Msquare]
  pr [script="echo '{\\"outcome\\":\\"succeeded\\",\\"context_updates\\":{\\"pr_url\\":\\"${PR_URL}\\"}}'", output_schema="routing"]
  start -> pr
  pr -> exit [condition="outcome=succeeded"]
}`;

/** A repo with a workflow and optionally a config.json; everything committed */
function makeRepo(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-config-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  const all: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/mini.dot": WORKFLOW,
    ".board/workflows/implement-ticket.dot": TICKET_WORKFLOW,
    ".scratch/feat/issues/01-add.md": "# 01: Add\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] works\n",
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

function makeRepoWithConfig(config: BoardConfig): string {
  return makeRepo({ ".board/config.json": `${JSON.stringify(config)}\n` });
}

/** A sandbox provider that records opens and removes and wraps the none provider's processes */
function fakeProvider(id: string, unavailable?: string) {
  const opened: string[] = [];
  const removed: string[] = [];
  const provider: SandboxProvider = {
    id,
    async unavailable() {
      return unavailable;
    },
    async open(run): Promise<Sandbox> {
      opened.push(run.id);
      return noneProvider.open(run);
    },
    async remove(run) {
      removed.push(run.id);
    },
  };
  return { provider, opened, removed };
}

/** A provider whose availability check takes a while, to test actions that wait for it */
function slowProvider(id: string, ms = 200) {
  const opened: string[] = [];
  const provider: SandboxProvider = {
    id,
    async unavailable() {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return undefined;
    },
    async open(run): Promise<Sandbox> {
      opened.push(run.id);
      return noneProvider.open(run);
    },
    async remove() {},
  };
  return { provider, opened };
}

function fakeBackend(prompt: () => Promise<LlmResult> = async () => ({ text: "done", aborted: false })): AgentBackend {
  return {
    id: "fake",
    async openSession() {
      return {
        async prompt() {
          return prompt();
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

function hangingBackend(): AgentBackend {
  let release: () => void = () => {};
  return {
    id: "fake",
    async openSession() {
      return {
        prompt: () =>
          new Promise<LlmResult>((resolve) => {
            release = () => resolve({ text: "", aborted: true });
          }),
        async steer() {},
        async followUp() {},
        async abort() {
          release();
        },
        async close() {},
      };
    },
  };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function manager(options: ConstructorParameters<typeof RunManager>[0]): RunManager {
  const m = new RunManager(options);
  managers.push(m);
  return m;
}

function workflowPath(repo: string): string {
  return join(repo, ".board", "workflows", "mini.dot");
}

describe(".board/config.json sandbox setting", () => {
  it("reads a known name, trims it, and without the setting applies none", () => {
    assert.deepEqual(readBoardConfig(makeRepo()), {});
    assert.deepEqual(readBoardConfig(makeRepoWithConfig({ sandbox: "none" })), { sandbox: "none" });
    const repo = makeRepo({ ".board/config.json": '{ "sandbox": " none " }\n' });
    assert.deepEqual(readBoardConfig(repo), { sandbox: "none" });
    const written = makeRepo();
    writeBoardConfig(written, { agent: "pi", sandbox: "none" });
    assert.deepEqual(readBoardConfig(written), { agent: "pi", sandbox: "none" });
  });

  it("refuses an unknown name and lists the known ones", () => {
    const unknown = makeRepoWithConfig({ sandbox: "docker" });
    assert.throws(() => readBoardConfig(unknown), /Unknown sandbox "docker".*available: none, srt/);
    assert.deepEqual(readBoardConfig(makeRepoWithConfig({ sandbox: "srt" })), { sandbox: "srt" });
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandbox": 3 }\n' })), /sandbox must be the name of a sandbox provider/);
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandbox": "" }\n' })), /sandbox must be the name of a sandbox provider/);
  });

  it("the command refuses a broken sandbox setting for serve and agent-fab start", () => {
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const repo = makeRepoWithConfig({ sandbox: "docker" });
    for (const args of [["serve", repo], ["start", "feat/01", "--repo", repo]]) {
      const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /Unknown sandbox "docker".*available: none, srt/);
    }
  });
});

describe("choosing the sandbox of runs", () => {
  it("records the provider in the run state, none without the setting", async () => {
    const repo = makeRepo();
    const m = manager({ repo, backends: [fakeBackend()] });
    assert.equal(m.sandbox, "none");
    const state = await m.createRun(workflowPath(repo), "A", { task: "A" });
    assert.equal(state.sandbox, "none");
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    const saved = JSON.parse(readFileSync(join(repo, ".board", "runs", `${state.id}.json`), "utf8")) as RunState;
    assert.equal(saved.sandbox, "none");
    assert.equal(summarizeRun(state).sandbox, "none");
  });

  it("reads the setting from the main checkout when the board starts, not from a run's branch", { skip: SKIP_IN_SANDBOX }, async () => {
    const alpha = fakeProvider("alpha");
    const beta = fakeProvider("beta");
    const repo = makeRepoWithConfig({ sandbox: "alpha" });
    const backends = [fakeBackend()];
    const first = manager({ repo, backends, sandboxProviders: [alpha.provider, beta.provider] });
    assert.equal(first.sandbox, "alpha");
    const state = await first.createRun(workflowPath(repo), "A", { task: "A" });
    assert.equal(state.sandbox, "alpha");
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(alpha.opened, [state.id]);
    assert.deepEqual(beta.opened, []);

    // the setting changes in the main checkout; the next board reads beta for new runs
    writeFileSync(join(repo, ".board", "config.json"), '{ "sandbox": "beta" }\n');
    const second = manager({ repo, backends, sandboxProviders: [alpha.provider, beta.provider] });
    assert.equal(second.sandbox, "beta");
    second.loadPersisted();
    assert.equal(second.get(state.id)!.state.sandbox, "alpha", "the run keeps the provider it recorded");
  });

  it("a resumed run uses the provider recorded in its state, also after the setting changed", { skip: SKIP_IN_SANDBOX }, async () => {
    const alpha = fakeProvider("alpha");
    const beta = fakeProvider("beta");
    const repo = makeRepoWithConfig({ sandbox: "alpha" });
    const first = manager({ repo, backends: [hangingBackend()], sandboxProviders: [alpha.provider, beta.provider] });
    const state = await first.createRun(workflowPath(repo), "Resume", { task: "Resume" });
    await waitFor(() => state.currentNode === "implement" && alpha.opened.length === 1);
    await first.cancel(state.id);
    await waitFor(() => state.status === "cancelled");
    first.flush();
    // a run branch's config must not count either: the worktree has its own copy
    writeFileSync(join(state.worktree, ".board", "config.json"), '{ "sandbox": "beta" }\n');
    writeFileSync(join(repo, ".board", "config.json"), '{ "sandbox": "beta" }\n');

    const second = manager({ repo, backends: [fakeBackend()], sandboxProviders: [alpha.provider, beta.provider] });
    assert.equal(second.sandbox, "beta", "new runs use the changed setting");
    second.loadPersisted();
    const resumed = second.get(state.id)!.state;
    assert.equal(resumed.sandbox, "alpha");
    await second.resume(state.id);
    await waitFor(() => resumed.status === "succeeded" || resumed.status === "failed");
    assert.equal(resumed.status, "succeeded", resumed.error);
    assert.equal(resumed.sandbox, "alpha");
    assert.equal(alpha.opened.length, 2, "the resumed run opened its sandbox with alpha again");
    assert.deepEqual(beta.opened, [], "the changed setting did not change the resumed run's provider");
  });

  it("removes the sandbox with the run's recorded provider", { skip: SKIP_IN_SANDBOX }, async () => {
    const alpha = fakeProvider("alpha");
    const repo = makeRepoWithConfig({ sandbox: "alpha" });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [alpha.provider] });
    const state = await m.createRun(workflowPath(repo), "A", { task: "A" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    await m.discard(state.id);
    assert.deepEqual(alpha.removed, [state.id]);
  });

  it("counts run files without the sandbox field as none", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    writeFileSync(
      join(repo, ".board", "runs", "old.json"),
      JSON.stringify({ id: "old", status: "cancelled", title: "Old", repoName: "app", workflowName: "Mini", workflowPath: "", worktree: "", branch: "run/old", baseBranch: "main", inputs: {}, goal: "", history: [], visits: {}, context: {}, stats: { tokens: 0, cost: 0 }, createdAt: 1, updatedAt: 1 }),
    );
    const m = manager({ repo });
    m.loadPersisted();
    assert.equal(m.get("old")!.state.sandbox, "none");
    assert.equal(sandboxOf(m.get("old")!.state), "none");
    assert.equal(readSavedRun(repo, "old")!.sandbox, "none");
  });
});

describe("a sandbox provider that is not available", () => {
  const REASON = "the shatter tool is missing";

  it("refuses a new run with why and what to do, with no fallback to none", async () => {
    const unavailable = fakeProvider("shattered", REASON);
    const repo = makeRepo();
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: unavailable.provider });
    const before = git(repo, "worktree", "list");
    await assert.rejects(
      m.createRun(workflowPath(repo), "A", { task: "A" }),
      (err: Error) =>
        /sandbox provider "shattered" is not available/.test(err.message) &&
        err.message.includes(REASON) &&
        /\.board\/config\.json/.test(err.message) &&
        /agent-fab stop/.test(err.message) &&
        /does not fall back to "none"/.test(err.message),
    );
    assert.equal(m.list().length, 0, "no run was created");
    assert.equal(git(repo, "worktree", "list"), before, "no worktree was created");
    assert.deepEqual(unavailable.opened, []);
  });

  it("also refuses a run when .board/config.json names the unavailable provider", async () => {
    const unavailable = fakeProvider("shattered", REASON);
    const repo = makeRepoWithConfig({ sandbox: "shattered" });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [unavailable.provider] });
    assert.equal(m.sandbox, "shattered");
    await assert.rejects(m.createRun(workflowPath(repo), "A", { task: "A" }), new RegExp(`not available: ${REASON}`));
    assert.equal(m.list().length, 0);
  });

  it("says why and what to do in agent-fab start and in board_start_ticket", async () => {
    const unavailable = fakeProvider("shattered", REASON);
    const repo = makeRepoWithConfig({ sandbox: "shattered" });
    const sockets = join(repo, "..", "sockets");
    mkdirSync(sockets, { recursive: true });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: unavailable.provider });
    const server = await startControlServer(m, { path: socketPath(repo, sockets), backlog: new Backlog(repo) });
    const saved = process.env.AGENT_FAB_SOCKET_DIR;
    process.env.AGENT_FAB_SOCKET_DIR = sockets;
    try {
      const io = { out: () => {}, err: () => {} };
      const command = parseCli(["start", "feat/01"]);
      assert.equal(command.name, "start");
      if (command.name !== "start") throw new Error("expected start");
      await assert.rejects(
        runCli(command, { connect: () => BoardClient.connect(server.path), io, pollMs: 10 }),
        (err: Error) => err.message.includes(REASON) && /\.board\/config\.json/.test(err.message) && /agent-fab stop/.test(err.message),
      );
      await assert.rejects(
        runBoardTool("board_start_ticket", { ticket: "feat/01" }, { cwd: repo }, async () => true),
        (err: Error) => err.message.includes(REASON) && /\.board\/config\.json/.test(err.message) && /agent-fab stop/.test(err.message),
      );
      assert.equal(m.list().length, 0, "no run was started");
    } finally {
      if (saved === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
      else process.env.AGENT_FAB_SOCKET_DIR = saved;
      await server.close();
    }
  });

  it("says why on the board when a ticket's run cannot start", async () => {
    const unavailable = fakeProvider("shattered", REASON);
    const repo = makeRepoWithConfig({ sandbox: "shattered" });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: unavailable.provider });
    const backlog = new Backlog(repo);
    await backlog.refresh();
    const app = new BoardApp({
      manager: m,
      tui: { requestRender() {} },
      terminal: { rows: 40, columns: 160 },
      demo: false,
      onQuit: () => {},
      backlog,
    });
    app.selectedId = "feat/01";
    app.handleInput("s");
    app.handleInput("\r");
    await waitFor(() => strip(app.render(160)).includes("not available"));
    const text = strip(app.render(160));
    assert.match(text, /sandbox provider "shattered" is not available/);
    assert.ok(text.includes(REASON));
    assert.match(text, /\.board\/config\.json/);
    assert.equal(m.list().length, 0);
  });

  it("does not start an autopilot pass, with the same reason", async () => {
    const unavailable = fakeProvider("shattered", REASON);
    const repo = makeRepoWithConfig({ sandbox: "shattered" });
    const m = manager({
      repo,
      executors: (): Executors => ({
        async openSession() {
          throw new Error("no run may start");
        },
        async runCommand() {
          return { exitCode: 0, output: "", timedOut: false };
        },
      }),
      sandboxProvider: unavailable.provider,
    });
    const pilot = new AutoPilot(m);
    await assert.rejects(
      pilot.start("feat"),
      (err: Error) => err.message.includes(REASON) && /\.board\/config\.json/.test(err.message) && /agent-fab stop/.test(err.message),
    );
    assert.deepEqual(pilot.list(), [], "no pass was created");
    assert.equal(git(repo, "branch", "--list", "auto/*"), "", "no collection branch was created");
    assert.equal(m.list().length, 0, "no run was started");
  });
});

describe("actions while a slow sandbox provider is asked", () => {
  /** A cancelled run whose provider is slow, ready to be resumed by another board */
  async function cancelledRun() {
    const repo = makeRepoWithConfig({ sandbox: "slow" });
    const slow = slowProvider("slow");
    const first = manager({ repo, backends: [hangingBackend()], sandboxProviders: [slow.provider] });
    const state = await first.createRun(workflowPath(repo), "Slow", { task: "Slow" });
    await waitFor(() => state.currentNode === "implement" && slow.opened.length === 1);
    await first.cancel(state.id);
    await waitFor(() => state.status === "cancelled");
    first.flush();
    await first.shutdown();
    const second = manager({ repo, backends: [fakeBackend()], sandboxProviders: [slow.provider] });
    second.loadPersisted();
    return { repo, slow, second, id: state.id, openedBefore: slow.opened.length };
  }

  it("a second resume while the provider is asked is refused and the stage runs once", { skip: SKIP_IN_SANDBOX }, async () => {
    const { slow, second, id, openedBefore } = await cancelledRun();
    const first = second.resume(id);
    assert.throws(() => second.resume(id), /The run is busy with a resume; wait until that is done and try again/);
    await first;
    const state = second.get(id)!.state;
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(slow.opened.length, openedBefore + 1, "the stage started once");
    assert.deepEqual(state.history.filter((s) => s.nodeId === "implement").map((s) => s.status), ["cancelled", "succeeded"]);
  });

  it("discard while a resume asks the provider is refused and the run stays", { skip: SKIP_IN_SANDBOX }, async () => {
    const { slow, second, id, openedBefore } = await cancelledRun();
    const pending = second.resume(id);
    await assert.rejects(second.discard(id), /The run is busy with a resume; wait until that is done and try again/);
    await pending;
    const state = second.get(id)!.state;
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.ok(second.get(id), "the run is still on the board");
    assert.equal(slow.opened.length, openedBefore + 1, "the stage started once");
  });

  it("shutdown while a resume asks the provider starts no runner", { skip: SKIP_IN_SANDBOX }, async () => {
    const { slow, second, id, openedBefore } = await cancelledRun();
    const pending = second.resume(id);
    const stopping = second.shutdown();
    await assert.rejects(pending, /The board is stopping/);
    await stopping;
    assert.equal(slow.opened.length, openedBefore, "no runner opened the sandbox");
    assert.equal(second.get(id)?.runner, undefined);
    assert.equal(second.get(id)?.state.status, "cancelled");
  });

  it("refuses pull_request=true for a sandboxed run before creating a worktree, with a message that says so", async () => {
    const repo = makeRepo({
      ".board/workflows/lib/deliver-pr.dot": DELIVER_WORKFLOW,
      ".board/workflows/pr.dot": `digraph PR {
        graph [goal="{{ inputs.task }}", pull_request=true]
        start [shape=Mdiamond] exit [shape=Msquare]
        work [prompt="work"]
        start -> work -> exit
      }`,
    });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: fakeProvider("alpha").provider });
    const before = git(repo, "worktree", "list");
    await assert.rejects(
      m.createRun(join(repo, ".board", "workflows", "pr.dot"), "PR", { task: "PR" }),
      (err: Error) =>
        /pull_request=true/.test(err.message) &&
        /sandboxed run/.test(err.message) &&
        /not available yet/.test(err.message) &&
        !/ticket \d+/.test(err.message),
    );
    assert.equal(m.list().length, 0, "no run was created");
    assert.equal(git(repo, "worktree", "list"), before, "no worktree was created");
  });

  it("refuses delivering a sandboxed run with a message that says so", { skip: SKIP_IN_SANDBOX }, async () => {
    const repo = makeRepo({ ".board/workflows/lib/deliver-pr.dot": DELIVER_WORKFLOW });
    const slow = slowProvider("slow");
    const writing: AgentBackend = {
      id: "fake",
      async openSession(options) {
        return {
          async prompt() {
            writeFileSync(join(options.cwd, "change.txt"), "x\n");
            return { text: "done", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
    };
    const m = manager({ repo, backends: [writing], sandboxProvider: slow.provider });
    const state = await m.createRun(workflowPath(repo), "Deliver", { task: "Deliver" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.match(m.deliverBlocker(state.id) ?? "", /Delivering a sandboxed run[\s\S]*not available yet/);
    assert.doesNotMatch(m.deliverBlocker(state.id) ?? "", /ticket \d+/);
    const openedBefore = slow.opened.length;
    await assert.rejects(m.deliver(state.id), /Delivering a sandboxed run as a pull\/merge request is not available yet/);
    assert.equal(state.context.pr_url, undefined, "no delivery started");
    assert.equal(slow.opened.length, openedBefore, "no sandbox was opened for a delivery");
  });

  it("refuses to resume a sandboxed run whose workflow was changed to pull_request=true, saying it is not available yet", { skip: SKIP_IN_SANDBOX }, async () => {
    const repo = makeRepoWithConfig({ sandbox: "alpha" });
    const alpha = fakeProvider("alpha");
    const first = manager({ repo, backends: [hangingBackend()], sandboxProviders: [alpha.provider] });
    const state = await first.createRun(workflowPath(repo), "Resume PR", { task: "Resume PR" });
    await waitFor(() => state.currentNode === "implement" && alpha.opened.length === 1);
    await first.cancel(state.id);
    await waitFor(() => state.status === "cancelled");
    first.flush();
    await first.shutdown();

    const file = workflowPath(repo);
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace('graph [goal="{{ inputs.task }}"]', 'graph [goal="{{ inputs.task }}", pull_request=true]'),
    );
    const second = manager({ repo, backends: [fakeBackend()], sandboxProviders: [alpha.provider] });
    second.loadPersisted();
    assert.match(second.resumeBlocker(state.id) ?? "", /pull_request=true[\s\S]*sandboxed run[\s\S]*not available yet/);
    assert.doesNotMatch(second.resumeBlocker(state.id) ?? "", /ticket \d+/);
    assert.throws(
      () => second.resume(state.id),
      (err: Error) => /pull_request=true/.test(err.message) && /sandboxed run/.test(err.message) && /not available yet/.test(err.message) && !/ticket \d+/.test(err.message),
    );
    assert.equal(alpha.opened.length, 1, "resume did not open the sandbox or start an agent");
    await second.discard(state.id);
  });

  it("a new run does not create a worktree or start when the board stops while the provider is asked", async () => {
    const repo = makeRepo();
    const slow = slowProvider("slow");
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: slow.provider });
    const worktreesBefore = git(repo, "worktree", "list");
    const starting = m.createRun(workflowPath(repo), "Stopped", { task: "Stopped" });
    const stopping = m.shutdown();
    await assert.rejects(starting, /The board is stopping/);
    await stopping;
    assert.equal(m.list().length, 0, "no run was created");
    assert.equal(git(repo, "worktree", "list"), worktreesBefore, "no worktree was created");
    assert.equal(slow.opened.length, 0, "no runner opened the sandbox");
  });
});

describe("showing the sandbox", () => {
  it("the details of a run show its sandbox, and old runs show none", () => {
    const base = {
      id: "r",
      title: "T",
      status: "succeeded",
      repoName: "r",
      workflowName: "W",
      workflowPath: "",
      branch: "run/r",
      baseBranch: "main",
      worktree: "/tmp/w",
      inputs: {},
      goal: "g",
      history: [],
      visits: {},
      context: {},
      stats: { tokens: 0, cost: 0 },
      createdAt: 0,
      updatedAt: 0,
    };
    const detail = (sandbox: string | undefined) =>
      strip(renderDetail({ run: { ...base, ...(sandbox === undefined ? {} : { sandbox }) } as unknown as RunState, stageIndex: 0, scroll: 0, unvisited: [], now: 1 }, 120, 30));
    assert.match(detail("srt"), /Sandbox\s+srt/);
    assert.match(detail("none"), /Sandbox\s+none/);
    assert.match(detail(undefined), /Sandbox\s+none/);
  });

  it("the header shows the sandbox unless it is none", () => {
    const header = (sandbox?: string) =>
      strip(renderHeader({ runs: [], repoLabel: "~/calc", demo: false, filter: "", filterActive: false, ...(sandbox ? { sandbox } : {}) }, 160));
    assert.match(header("srt"), /sandbox srt/);
    assert.doesNotMatch(header("none"), /sandbox|none/);
    assert.doesNotMatch(header(undefined), /sandbox|none/);
  });

  it("the board's header takes the provider from the board", () => {
    const repo = makeRepo();
    const m = manager({ repo, sandboxProvider: fakeProvider("srt").provider });
    const app = new BoardApp({
      manager: m,
      tui: { requestRender() {} },
      terminal: { rows: 40, columns: 160 },
      demo: false,
      onQuit: () => {},
      backlog: new Backlog(repo),
    });
    assert.match(strip(app.render(160)), /sandbox srt/);
  });

  it("summarizeRun carries the sandbox and old files count as none", () => {
    const workflow = { name: "W", nodes: new Map(), edges: [], attrs: {} } as never;
    const state = createRunState({ id: "r", title: "T", workflow, workflowPath: "w.dot", repo: "/r", repoName: "r", worktree: "/r", branch: "run/r", baseBranch: "main", inputs: {}, sandbox: "srt" });
    assert.equal(summarizeRun(state).sandbox, "srt");
    const old = { ...state } as Partial<RunState>;
    delete old.sandbox;
    assert.equal(summarizeRun(old as RunState).sandbox, "none");
  });
});
