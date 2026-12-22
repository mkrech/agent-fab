// A plugin's way to agent-fab (plugin-shared/agent-fab.ts): the real command, against a control server
// with a run that waits at a gate.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type BoardSummary, actsUnasked, callTool, watchBoards } from "../plugin-shared/agent-fab.ts";
import { BOARD_TOOLS } from "../plugin-shared/board-tools.ts";
import { RunManager } from "../src/board/manager.ts";
import { CLI_COMMANDS, commandOfTool } from "../src/cli.ts";
import { BOARD_TOOL_NAMES } from "../src/control/board-tools.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, resolveAnswer, startControlServer } from "../src/control/server.ts";
import { type ToolInput, toolCall } from "../src/control/tool-call.ts";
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
  revise -> approve
}`;

const executors = (): Executors => ({
  openSession: async () => ({ prompt: async () => ({ text: "done", aborted: false }), steer: async () => {}, followUp: async () => {}, abort: async () => {}, close: async () => {} }),
  runCommand: async () => ({ exitCode: 0, output: "", timedOut: false }),
});

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-plugin-")));
const sockets = join(root, "sockets");
const repo = join(root, "app");
const workflow = join(root, "gate.dot");
const savedSocketDir = process.env.AGENT_FAB_SOCKET_DIR;
let server: ControlServer;
let manager: RunManager;

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const question = (id: string) => manager.get(id)?.state.pending;

async function waitingRun(title: string): Promise<string> {
  const { id } = await manager.createRun(workflow, title, { task: title });
  await waitFor(() => question(id) !== undefined);
  return id;
}

/** agent-fab tool without its process */
const tool = async (name: string, input: ToolInput) => JSON.parse((await toolCall([name], JSON.stringify(input))).output);

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  mkdirSync(repo, { recursive: true });
  writeFileSync(workflow, GATE_WORKFLOW);
  manager = new RunManager({ repo, noGit: true, executors });
  server = await startControlServer(manager, { path: socketPath(repo, sockets) });
});

after(async () => {
  await server.close();
  if (savedSocketDir === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
  else process.env.AGENT_FAB_SOCKET_DIR = savedSocketDir;
  rmSync(root, { recursive: true, force: true });
});

describe("callTool", () => {
  it("has a description for every tool there is, and no other", () => {
    assert.deepEqual(BOARD_TOOLS.map((t) => t.name).sort(), [...BOARD_TOOL_NAMES].sort());
    // each has its command in the shell, under the name the texts there give it
    for (const name of BOARD_TOOL_NAMES) assert.ok((CLI_COMMANDS as readonly string[]).includes(commandOfTool(name)), name);
  });

  it("does nothing on a no, and what was asked on a yes", async () => {
    const run = await waitingRun("Plan one");
    const asked: string[] = [];
    const say = (yes: boolean) => async (title: string, message: string) => {
      asked.push(`${title} ${message}`);
      return yes;
    };
    assert.equal(await callTool("board_answer", { run, choice: "A" }, { ask: say(false) }), `The user declined to answer "Accept plan?" of #${run}.`);
    assert.ok(question(run));
    assert.match(await callTool("board_answer", { run, choice: "A" }, { ask: say(true) }), /^Answered "Accept plan\?"/);
    assert.equal(asked.length, 2);
    await waitFor(() => manager.get(run)?.state.status === "succeeded");
  });

  it("asks again when the run meanwhile waits with a newer question, though it reads the same", async () => {
    const run = await waitingRun("Plan two");
    const first = question(run)!.id;
    let asked = 0;
    const out = await callTool("board_answer", { run, choice: "A" }, {
      async ask() {
        if (++asked > 1) return false;
        // somebody else sends the plan back while the person reads the question
        const q = question(run)!;
        manager.answer(run, resolveAnswer(manager, { run, choice: "R", question: q.id }));
        await waitFor(() => question(run) !== undefined && question(run)!.id !== first);
        return true;
      },
    });
    assert.equal(asked, 2);
    assert.match(out, /declined/);
    assert.ok(question(run), "the newer question still waits");
  });

  it("refuses what needs a yes where nobody can be asked, also with an agreed question", async () => {
    const run = await waitingRun("Plan three");
    await assert.rejects(callTool("board_cancel", { run }), /needs the user's confirmation, and this session cannot ask/);
    const { question: q } = await tool("board_cancel", { params: { run }, canAsk: true });
    assert.match((await tool("board_cancel", { params: { run }, agreed: q })).error, /needs the user's confirmation/);
    assert.equal(manager.get(run)?.state.status, "waiting");
  });

  it("takes a yes to something else for none", async () => {
    const [run, other] = [await waitingRun("Plan four"), await waitingRun("Plan five")];
    const { question: q } = await tool("board_cancel", { params: { run }, canAsk: true });
    assert.equal((await tool("board_cancel", { params: { run: other }, canAsk: true, agreed: q })).question.about, other);
    assert.equal(manager.get(other)?.state.status, "waiting");
  });

  it("passes errors on, also of a tool there is not", async () => {
    await assert.rejects(callTool("board_log", { run: "nope" }), /nope/);
    await assert.rejects(callTool("board_nope", {}), /Unknown board tool: board_nope/);
    assert.equal((await toolCall([], "")).code, 1);
  });

  it("is not for the agent of a run", async () => {
    process.env.AGENT_FAB = "1";
    try {
      await assert.rejects(callTool("board_status", {}), /cannot use the board it runs on/);
    } finally {
      delete process.env.AGENT_FAB;
    }
  });
});

describe("watchBoards", () => {
  it("tells how the boards stand and every question once, until it is stopped", { timeout: 60_000 }, async () => {
    const before = await waitingRun("Before");
    const summaries: (BoardSummary | undefined)[] = [];
    const notices: string[] = [];
    const watch = watchBoards({ onChange: (s) => void summaries.push(s), onQuestions: (n) => void notices.push(n) });
    try {
      await waitFor(() => notices.length > 0);
      assert.ok(notices[0]!.includes(`#${before} Accept plan? (Before)`) || notices[0]!.includes(`#${before} waits: Accept plan? (Before)`), notices[0]);
      assert.equal(summaries.at(-1)?.where, "app");
      const waiting = summaries.at(-1)!.waiting;
      const later = await waitingRun("Later");
      await waitFor(() => notices.length > 1);
      assert.equal(notices[1], `agent-fab app #${later} waits: Accept plan? (Later)`);
      await waitFor(() => summaries.at(-1)?.waiting === waiting + 1);
      assert.equal(notices.length, 2);
    } finally {
      watch.stop();
    }
    const seen = summaries.length;
    await waitingRun("After");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(summaries.length, seen);
  });
});

describe("actsUnasked", () => {
  it("sees every command that acts, however it is called", () => {
    const acting = CLI_COMMANDS.filter((c) => !["tickets", "status", "log", "diff", "watch", "start", "auto"].includes(c));
    assert.ok(acting.includes("merge") && acting.includes("auto-discard"));
    for (const name of acting) assert.equal(actsUnasked(`agent-fab ${name} a3d7d8 --yes`), true, name);
    for (const command of [
      "agent-fab start calc/03", "agent-fab auto calc --max 2", "agent-fab stop", "echo '{}' | agent-fab tool board_merge",
      "cd /tmp/app && agent-fab merge a3d7d8 -y", "npx agent-fab@latest start 03", "node /opt/agent-fab/bin/agent-fab.js start 03", "node bin/agent-fab.ts discard x --yes",
      "sh -c 'agent-fab merge a3d7d8 --yes'", '"/usr/local/bin/agent-fab" start 03', "agent-fab merge a3d7d8 \\\n  --yes", "agent-fab --agent pi start 03",
      "agent-fab status; agent-fab start 03", "X=$(agent-fab start 03)", "agent-fab merge a3d7d8 --dry-run --yes",
    ]) assert.equal(actsUnasked(command), true, command);
  });

  it("reads past a text in quotes, whatever is in it", () => {
    for (const text of ["a; then b", "fine (but hurry)", "R&D", "a | b", "line 1\nline 2", "see `x`", "a > b", "it's"]) {
      for (const command of [`agent-fab answer a3d7d8 A --text "${text}" --yes`, `agent-fab new "${text}" -y`, `sh -c 'agent-fab steer a3d7d8 "${text}" --yes'`, `sh -c "agent-fab steer a3d7d8 \\"${text}\\" --yes"`]) {
        assert.equal(actsUnasked(command), true, command);
      }
      assert.equal(actsUnasked(`agent-fab answer a3d7d8 A --text "${text}"`), false, text);
    }
    for (const command of [
      "agent-fab steer a3d7d8 'a; b' --yes", "agent-fab steer a3d7d8 a\\;b --yes", 'agent-fab steer a3d7d8 "say \\"a; b\\"" --yes', 'agent-fab --pi "my pi" start 03',
      "sh -c 'agent-fab stop'; echo 'done'", "sh -c 'agent-fab merge a3d7d8 --yes'; echo 'done'", "sh -c 'agent-fab status'; agent-fab new 'x' --yes",
      "# don't wait\nagent-fab steer a3d7d8 'a; b' --yes",
    ]) assert.equal(actsUnasked(command), true, command);
  });

  it("reads past a redirect, also before the command", () => {
    for (const command of [
      "agent-fab 2>/dev/null start 03", "agent-fab >out.txt stop", "agent-fab > 'out 1.txt' stop", "agent-fab 2>&1 start 03", "agent-fab &>log start 03", "agent-fab>>log start 03",
      "agent-fab merge a3d7d8 2>&1 --yes", "agent-fab merge a3d7d8 --yes>log", "agent-fab < in tool board_merge",
    ]) assert.equal(actsUnasked(command), true, command);
    for (const command of ["agent-fab 2>/dev/null status", "agent-fab status >start", "agent-fab status 2>&1 && rm -f x --yes", "agent-fab auto calc 2>/dev/null --dry-run", "agent-fab diff a3d7d8 > stop"]) {
      assert.equal(actsUnasked(command), false, command);
    }
  });

  it("lets pass what only looks, what does nothing without --yes, and what is not agent-fab", () => {
    for (const command of [
      "agent-fab status --json", "agent-fab log a3d7d8", "agent-fab diff a3d7d8 | head", "agent-fab tickets calc", "agent-fab merge a3d7d8", "agent-fab merge a3d7d8 --dry-run",
      "agent-fab auto calc --dry-run", "agent-fab --help", "cd ~/agent-fab && npm start", "cat docs/agent-fab.md", "ls agent-fab", "my-agent-fab start", "npm test -- --yes",
      "agent-fab status && rm -f x --yes", "pi-fab start 03",
    ]) assert.equal(actsUnasked(command), false, command);
  });
});
