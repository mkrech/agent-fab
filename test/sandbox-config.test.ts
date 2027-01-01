// Choosing the sandbox of a repo: .board/config.json `sandbox`, the run state's provider, the
// unavailable-provider message on every start path, the detail view and the header.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import type { SandboxProvider } from "../src/exec/sandbox.ts";
import { BoardApp } from "../src/tui/app.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { renderHeader } from "../src/tui/header.ts";
import { type TestBox, createTestBox } from "./box.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { git, makeRepo as makeRepoShared, strip, waitFor } from "./helpers.ts";
import { fakeBackend } from "./sandbox-helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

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

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/implement-ticket.dot": TICKET_WORKFLOW,
  ".scratch/feat/issues/01-add.md": "# 01: Add\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] works\n",
};

function makeRepo(files: Record<string, string> = {}): string {
  return makeRepoShared({ ...REPO_FILES, ...files });
}

function makeRepoWithConfig(config: BoardConfig): string {
  return makeRepo({ ".board/config.json": `${JSON.stringify(config)}\n` });
}

/** The test box under this name, with the ids of the runs it was opened for and removed with */
function fakeProvider(id: string, unavailable?: string) {
  const box = createTestBox({ id });
  const opened: string[] = [];
  const provider: TestBox = {
    ...box,
    async unavailable() {
      return unavailable;
    },
    open(run) {
      opened.push(run.id);
      return box.open(run);
    },
  };
  return { provider, opened, removed: box.removed };
}

/** A provider whose availability check takes a while, to test actions that wait for it */
function slowProvider(id: string, ms = 200) {
  const { provider, opened } = fakeProvider(id);
  provider.unavailable = async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return undefined;
  };
  return { provider, opened };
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
    assert.throws(() => readBoardConfig(unknown), /Unknown sandbox "docker" \(available: none, openshell\)$/);
    assert.deepEqual(readBoardConfig(makeRepoWithConfig({ sandbox: "none" })), { sandbox: "none" });
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandbox": 3 }\n' })), /sandbox must be the name of a sandbox provider/);
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandbox": "" }\n' })), /sandbox must be the name of a sandbox provider/);
  });

  it("refuses srt and gondolin as removed, naming none", () => {
    for (const id of ["srt", "gondolin"]) {
      const repo = makeRepoWithConfig({ sandbox: id });
      const message = (err: Error) => err.message.includes(id) && /removed/.test(err.message) && /"none"/.test(err.message);
      assert.throws(() => readBoardConfig(repo), message);
      assert.throws(() => new RunManager({ repo: makeRepo(), sandbox: id }), message);
    }
    assert.throws(
      () => readBoardConfig(makeRepoWithConfig({ sandbox: "srt" })),
      (err: Error) => !/gondolin/.test(err.message),
      "the message for srt does not name another removed provider",
    );
  });

  it("the command refuses a broken sandbox setting for serve and agent-fab start", () => {
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const docker = makeRepoWithConfig({ sandbox: "docker" });
    for (const args of [["serve", docker], ["start", "feat/01", "--repo", docker]]) {
      const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /Unknown sandbox "docker" \(available: none, openshell\)$/m);
    }
    for (const id of ["srt", "gondolin"]) {
      const repo = makeRepoWithConfig({ sandbox: id });
      for (const args of [["serve", repo], ["start", "feat/01", "--repo", repo]]) {
        const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
        assert.equal(r.status, 2, r.stdout + r.stderr);
        assert.match(r.stderr, new RegExp(`${id}.*removed`));
        assert.match(r.stderr, /"none"/);
      }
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
    // a run branch's config must not count either: the box has its own copy
    writeFileSync(join(alpha.provider.work(state.id), ".board", "config.json"), '{ "sandbox": "beta" }\n');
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
    const before = git(repo, "branch", "--list");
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
    assert.equal(git(repo, "branch", "--list"), before, "no branch was created");
    assert.deepEqual(unavailable.opened, []);
  });

  it("refuses a run whose agents the provider cannot run, with its reason and no branch", async () => {
    const repo = makeRepoWithConfig({ sandbox: "box" });
    const asked: string[][] = [];
    const provider: SandboxProvider = {
      ...fakeProvider("box").provider,
      async agentBlocker(agents) {
        asked.push([...agents]);
        return "the box has no login for this agent";
      },
    };
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [provider] });
    const before = git(repo, "branch", "--list");
    await assert.rejects(m.createRun(workflowPath(repo), "A", { task: "A" }), /the box has no login for this agent/);
    assert.deepEqual(asked, [["fake"]]);
    assert.equal(m.list().length, 0);
    assert.equal(git(repo, "branch", "--list"), before);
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

  it("refuses pull_request=true for a sandboxed run before creating its branch, with a message that says so", async () => {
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
    const before = git(repo, "branch", "--list");
    await assert.rejects(
      m.createRun(join(repo, ".board", "workflows", "pr.dot"), "PR", { task: "PR" }),
      (err: Error) =>
        /pull_request=true/.test(err.message) &&
        /sandboxed run/.test(err.message) &&
        /not available yet/.test(err.message) &&
        !/ticket \d+/.test(err.message),
    );
    assert.equal(m.list().length, 0, "no run was created");
    assert.equal(git(repo, "branch", "--list"), before, "no branch was created");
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

  it("a new run does not create a branch or start when the board stops while the provider is asked", async () => {
    const repo = makeRepo();
    const slow = slowProvider("slow");
    const m = manager({ repo, backends: [fakeBackend()], sandboxProvider: slow.provider });
    const branchesBefore = git(repo, "branch", "--list");
    const starting = m.createRun(workflowPath(repo), "Stopped", { task: "Stopped" });
    const stopping = m.shutdown();
    await assert.rejects(starting, /The board is stopping/);
    await stopping;
    assert.equal(m.list().length, 0, "no run was created");
    assert.equal(git(repo, "branch", "--list"), branchesBefore, "no branch was created");
    assert.equal(slow.opened.length, 0, "no runner opened the sandbox");
  });
});

describe("a run from the removed srt sandbox", () => {
  it("can be seen on the board and discarded, and every action that would open its sandbox is refused", async () => {
    const repo = makeRepo();
    const root = dirname(repo);
    const id = "old-srt";
    const worktree = join(root, `app-run-${id}`);
    const branch = `run/${id}`;
    git(repo, "worktree", "add", "-q", "-b", branch, worktree);
    writeFileSync(join(worktree, "uncommitted.txt"), "work not yet committed\n");
    const state = {
      id,
      title: "Old srt run",
      workflowPath: workflowPath(repo),
      workflowName: "Mini",
      repo,
      repoName: "app",
      worktree,
      branch,
      baseBranch: "main",
      inputs: { task: "Old" },
      goal: "Old",
      sandbox: "srt",
      status: "interrupted",
      currentNode: "implement",
      verifyStarted: false,
      history: [],
      visits: {},
      context: {},
      stats: { tokens: 0, cost: 0 },
      createdAt: 1,
      updatedAt: 1,
    };
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    writeFileSync(join(repo, ".board", "runs", `${id}.json`), JSON.stringify(state));
    const m = manager({ repo, backends: [fakeBackend()] });
    m.loadPersisted();
    const run = m.get(id)!;
    assert.equal(run.state.sandbox, "srt");
    assert.deepEqual(m.list().map((r) => r.id), [id], "the old run is on the board");
    const app = new BoardApp({
      manager: m,
      tui: { requestRender() {} },
      terminal: { rows: 40, columns: 160 },
      demo: false,
      onQuit: () => {},
      backlog: new Backlog(repo),
    });
    assert.match(strip(app.render(160)), /Old srt run/);
    assert.match(strip(renderDetail({ run: run.state, stageIndex: 0, scroll: 0, unvisited: [], now: 1 }, 120, 30)), /Sandbox\s+srt/);

    const blocked = (text: string) =>
      /srt/.test(text) &&
      /removed/.test(text) &&
      text.includes(worktree) &&
      /commit what is left/i.test(text) &&
      /uncommitted/i.test(text) &&
      new RegExp(`run/${id}`).test(text) &&
      /discard/i.test(text) &&
      /merge/i.test(text);
    const removed = (err: Error) => blocked(err.message);
    assert.ok(blocked(m.resumeBlocker(id) ?? ""), "the refusal names the worktree and says to commit, merge and discard");
    assert.throws(() => m.resume(id), removed);
    assert.ok(blocked(m.returnBlocker(id) ?? ""));
    await assert.rejects(m.returnRun(id, "more"), removed);
    assert.ok(blocked(m.updateBlocker(id) ?? ""));
    await assert.rejects(m.update(id), removed);
    assert.ok(blocked(m.mergeBlocker(id) ?? ""));
    await assert.rejects(m.merge(id), removed);
    assert.ok(blocked(m.deliverBlocker(id) ?? ""));
    assert.throws(() => m.deliver(id), removed);
    await assert.rejects(m.needsUpdate(id), removed);
    await assert.rejects(m.diff(id), removed);
    await assert.rejects(m.openShell(id), removed);
    await assert.rejects(m.files(id), removed);
    assert.equal(existsSync(worktree), true, "refused actions did not remove the worktree");
    assert.equal(readFileSync(join(worktree, "uncommitted.txt"), "utf8"), "work not yet committed\n", "refused actions did not lose uncommitted work");
    assert.notEqual(git(repo, "rev-parse", "--verify", branch), "", "refused actions did not remove the branch");

    // the finished test run: return, update and merge are refused the same way
    run.state.status = "succeeded";
    run.state.finishedAt = 2;
    assert.match(m.returnBlocker(id) ?? "", /srt.*removed/i);
    assert.match(m.updateBlocker(id) ?? "", /srt.*removed/i);
    assert.match(m.mergeBlocker(id) ?? "", /srt.*removed/i);

    await m.discard(id);
    assert.equal(m.get(id), undefined, "discard removes the run");
    assert.equal(existsSync(worktree), false, "discard removes the worktree");
    assert.equal(git(repo, "branch", "--list", branch), "");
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
    assert.match(detail("box"), /Sandbox\s+box/);
    assert.match(detail("none"), /Sandbox\s+none/);
    assert.match(detail(undefined), /Sandbox\s+none/);
  });

  it("the header shows the sandbox unless it is none", () => {
    const header = (sandbox?: string) =>
      strip(renderHeader({ runs: [], repoLabel: "~/calc", demo: false, filter: "", filterActive: false, ...(sandbox ? { sandbox } : {}) }, 160));
    assert.match(header("box"), /sandbox box/);
    assert.doesNotMatch(header("none"), /sandbox|none/);
    assert.doesNotMatch(header(undefined), /sandbox|none/);
  });

  it("the board's header takes the provider from the board", () => {
    const repo = makeRepo();
    const m = manager({ repo, sandboxProvider: fakeProvider("box").provider });
    const app = new BoardApp({
      manager: m,
      tui: { requestRender() {} },
      terminal: { rows: 40, columns: 160 },
      demo: false,
      onQuit: () => {},
      backlog: new Backlog(repo),
    });
    assert.match(strip(app.render(160)), /sandbox box/);
  });

  it("summarizeRun carries the sandbox and old files count as none", () => {
    const workflow = { name: "W", nodes: new Map(), edges: [], attrs: {} } as never;
    const state = createRunState({ id: "r", title: "T", workflow, workflowPath: "w.dot", repo: "/r", repoName: "r", worktree: "/r", branch: "run/r", baseBranch: "main", inputs: {}, sandbox: "box" });
    assert.equal(summarizeRun(state).sandbox, "box");
    const old = { ...state } as Partial<RunState>;
    delete old.sandbox;
    assert.equal(summarizeRun(old as RunState).sandbox, "none");
  });
});
