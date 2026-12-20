// The logic of the opencode plugin's TUI part, with the plugins' board watch, against a real control server
// with a run waiting at a gate; opencode's dialogs and toasts are stand-ins.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type TuiUi, answerWaiting, boardCommand, statusText } from "../opencode-plugin/tui-logic.ts";
import { type BoardSummary, type BoardWatch, watchBoards } from "../plugin-shared/agent-fab.ts";
import { RunManager } from "../src/board/manager.ts";
import { type Confirm, runBoardTool } from "../src/control/board-tools.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import type { Executors } from "../src/engine/types.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const GATE_WORKFLOW = `digraph Gate {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  approve [shape=hexagon, label="Accept plan?"]
  revise [prompt="Revise"]
  start -> approve
  approve -> exit [label="[A] Accept"]
  approve -> revise [label="[R] Revise"]
  revise -> exit
}`;

const executors = (): Executors => ({
  async openSession() {
    return {
      prompt: async () => ({ text: "done", aborted: false }),
      steer: async () => {},
      followUp: async () => {},
      abort: async () => {},
      close: async () => {},
    };
  },
  runCommand: async () => ({ exitCode: 0, output: "", timedOut: false }),
});

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-octui-")));
const sockets = join(root, "sockets");
const repo = join(root, "app");
const savedSocketDir = process.env.AGENT_FAB_SOCKET_DIR;
const savedAutostart = process.env.AGENT_FAB_AUTOSTART;
let server: ControlServer;
let manager: RunManager;
let watch: BoardWatch;
const changes: (BoardSummary | undefined)[] = [];
const notices: string[] = [];
let runId = "";

/** opencode's ui with scripted dialog answers; records toasts and dialogs */
function fakeUi(answers: unknown[]): TuiUi & { toasts: { message: string; variant?: string }[]; dialogs: string[] } {
  const ui = {
    toasts: [] as { message: string; variant?: string }[],
    dialogs: [] as string[],
    toast: { show: (o: { message: string; variant?: string }) => void ui.toasts.push(o) },
    dialog: {
      async alert(o: { title: string; message: string }) {
        ui.dialogs.push(`alert: ${o.message}`);
      },
      async prompt(o: { title: string }) {
        ui.dialogs.push(`prompt: ${o.title}`);
        return answers.shift() as string | undefined;
      },
      async select(o: { title: string; options: readonly { title: string; value: unknown }[] }) {
        ui.dialogs.push(`select: ${o.title}: ${o.options.map((x) => x.title).join(" | ")}`);
        const pick = answers.shift() as ((options: readonly { title: string; value: unknown }[]) => unknown) | undefined;
        return pick?.(o.options);
      },
    },
  };
  return ui as never;
}

const byTitle = (prefix: string) => (options: readonly { title: string; value: unknown }[]) => options.find((o) => o.title.startsWith(prefix))?.value;

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  process.env.AGENT_FAB_AUTOSTART = "0";
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "gate.dot"), GATE_WORKFLOW);
  manager = new RunManager({ repo, noGit: true, executors });
  server = await startControlServer(manager, { path: socketPath(repo, sockets) });
  watch = watchBoards({ onChange: (s) => changes.push(s), onQuestions: (notice) => notices.push(notice) });
  const state = await manager.createRun(join(repo, "gate.dot"), "Add rate limiting", { task: "Add rate limiting" });
  runId = state.id;
  await waitFor(() => manager.get(runId)?.state.status === "waiting");
});

after(async () => {
  watch.stop();
  await server.close();
  if (savedSocketDir === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
  else process.env.AGENT_FAB_SOCKET_DIR = savedSocketDir;
  if (savedAutostart === undefined) delete process.env.AGENT_FAB_AUTOSTART;
  else process.env.AGENT_FAB_AUTOSTART = savedAutostart;
  rmSync(root, { recursive: true, force: true });
});

describe("board watch", () => {
  it("finds the board, counts its runs and announces a new question once", async () => {
    await waitFor(() => notices.length > 0 && changes.at(-1)?.waiting === 1);
    assert.deepEqual(changes.at(-1), { where: "app", running: 0, waiting: 1 });
    assert.deepEqual(notices, [`agent-fab app #${runId} waits: Accept plan? (Add rate limiting)`]);
    assert.deepEqual(watch.waiting().map((w) => `${w.board} #${w.run.id} ${w.run.question.title}`), [`app #${runId} Accept plan?`]);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(notices.length, 1, "announced once, not on every update");
  });
});

describe("board_answer (an agent's tool call)", () => {
  const answer = { run: (params: object, _here: undefined, confirm: Confirm | undefined) => runBoardTool("board_answer", params, undefined, confirm) };

  it("refuses without a way to ask the person; the gate stays open", async () => {
    await assert.rejects(answer.run({ run: runId, choice: "A" }, undefined, undefined), /needs the user's confirmation/);
    assert.equal(manager.get(runId)?.state.status, "waiting");
  });

  it("asks the person first and leaves the gate open when they decline", async () => {
    const asked: string[] = [];
    const out = await answer.run({ run: runId, choice: "A" }, undefined, async (title, message) => {
      asked.push(`${title} ${message}`);
      return false;
    });
    assert.deepEqual(asked, [`Answer question? app: #${runId} Add rate limiting\nAccept plan?: A`]);
    assert.equal(out, `The user declined to answer "Accept plan?" of #${runId}.`);
    assert.equal(manager.get(runId)?.state.status, "waiting");
  });
});

describe("opencode TUI logic", () => {
  it("writes the status line", () => {
    assert.equal(statusText({ where: "app", running: 1, waiting: 0 }), "app: 1 running");
    assert.equal(statusText({ where: "2 boards", running: 0, waiting: 2 }), "2 boards: 0 running · 2 waiting");
  });

  it("/board shows the boards when nothing waits, or on request", async () => {
    const ui = fakeUi([]);
    await boardCommand(ui, [], { cwd: repo });
    assert.match(ui.dialogs[0]!, /^alert: agent-fab app · /);
    const asked = fakeUi([byTitle("Show the boards")]);
    await boardCommand(asked, watch.waiting(), { cwd: repo });
    assert.match(asked.dialogs.at(-1)!, /^alert: agent-fab app · /);
  });

  it("/board lets the person pick a waiting question, answers it and confirms with a toast", async () => {
    const ui = fakeUi([byTitle(`#${runId}`), byTitle("[A]")]);
    await boardCommand(ui, watch.waiting(), { cwd: repo });
    assert.match(ui.dialogs[0]!, new RegExp(`^select: agent-fab: waiting for you: #${runId} Accept plan\\? \\| Show the boards$`));
    assert.equal(ui.dialogs[1], "select: Accept plan?: [A] Accept | [R] Revise");
    assert.deepEqual(ui.toasts.map((t) => t.variant), ["success"]);
    assert.match(ui.toasts[0]!.message, new RegExp(`Answered "Accept plan\\?" of #${runId} \\(Add rate limiting\\) on app: A`));
    await waitFor(() => manager.get(runId)?.state.status === "succeeded");
    await waitFor(() => changes.at(-1)?.waiting === 0);
    assert.deepEqual(watch.waiting(), []);
  });

  it("does not give the answer to a newer question of the run", async () => {
    const { id } = await manager.createRun(join(repo, "gate.dot"), "Asked again", { task: "Asked again" });
    await waitFor(() => watch.waiting().some((w) => w.run.id === id));
    const waiting = watch.waiting().find((w) => w.run.id === id)!;
    const ui = fakeUi([byTitle("[A]")]);
    await answerWaiting(ui, { ...waiting, run: { ...waiting.run, question: { ...waiting.run.question, id: "older" } } });
    assert.deepEqual(ui.toasts.map((t) => t.variant), ["error"]);
    assert.match(ui.toasts[0]!.message, /has a newer question: Accept plan\?/);
    assert.equal(manager.get(id)?.state.status, "waiting");
  });

  it("/board does nothing when the person closes the dialog", async () => {
    const ui = fakeUi([() => undefined]);
    await boardCommand(ui, [], { cwd: repo });
    await boardCommand(fakeUi([() => undefined]), [{ board: "app", run: { id: "x", question: { id: "q", title: "T", options: [] } } } as never], { cwd: repo });
    assert.deepEqual(ui.toasts, []);
  });
});
