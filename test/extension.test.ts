// The pi extension against real control servers, loaded with a stand-in for pi's ExtensionAPI.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/agent-fab.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { boardRunning } from "../src/control/start.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { SHORT_TMP } from "./short-tmp.ts";

interface Tool {
  execute(id: string, params: Record<string, unknown>, signal?: unknown, onUpdate?: unknown, ctx?: unknown): Promise<{ content: { type: string; text: string }[] }>;
}

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-ext-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const tools: Record<string, Tool> = {};
type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
const handlers: Record<string, Handler> = {};
const commands: Record<string, Handler> = {};
const savedSocketDir = process.env.AGENT_FAB_SOCKET_DIR;

/** A board for repo <root>/<dir>/app with one finished run of the given id (loaded from .board/runs) */
async function board(dir: string, runId: string, title: string): Promise<void> {
  const repo = join(root, dir, "app");
  mkdirSync(join(repo, ".board", "runs"), { recursive: true });
  const now = Date.now();
  const state = {
    id: runId,
    title,
    workflowPath: "x.dot",
    workflowName: "Quick",
    repo,
    repoName: "app",
    worktree: repo,
    branch: `run/${runId}`,
    baseBranch: "main",
    inputs: {},
    goal: title,
    status: "succeeded",
    verifyStarted: true,
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: now,
    updatedAt: now,
  };
  writeFileSync(join(repo, ".board", "runs", `${runId}.json`), JSON.stringify(state));
  const manager = new RunManager({ repo, noGit: true });
  manager.loadPersisted();
  servers.push(await startControlServer(manager, { path: socketPath(repo, sockets) }));
}

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  const pi = {
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
    registerCommand(name: string, command: { handler: Handler }) {
      commands[name] = command.handler;
    },
    registerTool(tool: Tool & { name: string }) {
      tools[tool.name] = tool;
    },
  };
  extension(pi as never);
  await board("work", "abc123", "Work run");
  await board("private", "abc123", "Private run");
});

after(async () => {
  for (const s of servers) await s.close();
  if (savedSocketDir === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
  else process.env.AGENT_FAB_SOCKET_DIR = savedSocketDir;
  rmSync(root, { recursive: true, force: true });
});

const text = async (tool: string, params: Record<string, unknown>) => (await tools[tool]!.execute("t", params)).content[0]!.text;

describe("pi extension", () => {
  it("names repos with the same name by their parent directory", async () => {
    const out = await text("board_status", {});
    assert.match(out, /agent-fab work\/app · /);
    assert.match(out, /agent-fab private\/app · /);
  });

  it("narrows board_status to the board named", async () => {
    const out = await text("board_status", { board: "private/app" });
    assert.match(out, /Private run/);
    assert.doesNotMatch(out, /Work run/);
  });

  it("refuses to answer a run id that exists on several boards and names them", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A" }), /exists on several boards: .*work\/app \(Work run\).*private\/app \(Private run\)|exists on several boards: .*private\/app \(Private run\).*work\/app \(Work run\)/);
  });

  it("answers on the board named (here refused by that board: its run has no question)", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A", board: "work/app" }), /Run abc123 has no open question/);
  });

  it("names the running boards when board matches none", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A", board: "nope" }), /No running agent-fab matches "nope"\. Running: .*work\/app/);
  });
});

describe("pi extension in a session", () => {
  it("shows the boards in the footer until the session ends", { timeout: 30_000 }, async () => {
    const footer: (string | undefined)[] = [];
    const changed = Promise.withResolvers<void>();
    const ui = {
      theme: { fg: (_color: string, text: string) => text },
      notify() {},
      setStatus(_key: string, text: string | undefined) {
        footer.push(text);
        if (text?.includes("2 boards")) changed.resolve();
      },
    };
    await handlers.session_start!({}, { hasUI: true, ui });
    await changed.promise;
    await handlers.session_shutdown!({}, {});
    assert.ok(footer.includes("◆ 2 boards: 0 running"), footer.join(" | "));
    assert.equal(footer.at(-1), undefined);
  });

  it("shows the boards for /board, a line per run", async () => {
    const notes: string[] = [];
    await commands.board!("private/app", { hasUI: true, ui: { notify: (m: string) => notes.push(m) } });
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /Private run/);
    assert.doesNotMatch(notes[0]!, /Work run/);
  });

  it("asks before a shell command that acts through agent-fab, and blocks it on a no", async () => {
    const asked: string[] = [];
    const shell = (command: string, yes?: boolean) =>
      handlers.tool_call!(
        { toolName: "bash", input: { command } },
        { hasUI: yes !== undefined, ui: { confirm: async (_title: string, message: string) => (asked.push(message), yes) } },
      );
    assert.equal(await shell("agent-fab merge abc123 --yes", true), undefined);
    assert.match(((await shell("agent-fab merge abc123 --yes", false)) as { reason: string }).reason, /declined/);
    assert.deepEqual(asked, ["agent-fab merge abc123 --yes", "agent-fab merge abc123 --yes"]);
    const alone = (await shell("agent-fab start 03")) as { block: boolean; reason: string };
    assert.equal(alone.block, true);
    assert.match(alone.reason, /cannot ask/);
    assert.equal(await shell("agent-fab status", false), undefined);
    assert.equal(await handlers.tool_call!({ toolName: "read", input: { path: "x" } }, { hasUI: false }), undefined);
    assert.equal(asked.length, 2);
  });
});

describe("pi extension starts the daemon of pi's repo", () => {
  const env = { idle: process.env.AGENT_FAB_IDLE_MINUTES, pi: process.env.AGENT_FAB_PI, autostart: process.env.AGENT_FAB_AUTOSTART };
  const started: string[] = [];
  before(() => {
    // the daemon inherits these: no idle stop during the test, no real pi for its model check
    process.env.AGENT_FAB_IDLE_MINUTES = "0";
    process.env.AGENT_FAB_PI = "false";
  });
  after(async () => {
    for (const repo of started) {
      const client = await BoardClient.connect(socketPath(repo, sockets));
      const closed = new Promise<void>((resolve) => client.onClose(resolve));
      await client.request("shutdown");
      await closed;
    }
    for (const [key, value] of [["AGENT_FAB_IDLE_MINUTES", env.idle], ["AGENT_FAB_PI", env.pi], ["AGENT_FAB_AUTOSTART", env.autostart]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** A git repo under root; with .board/ when set up for agent-fab */
  const gitRepo = (name: string, board: boolean) => {
    const repo = join(root, name);
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    if (board) mkdirSync(join(repo, ".board"));
    return repo;
  };
  const ctx = (cwd: string, notes: string[]) => ({ cwd, hasUI: true, ui: { notify: (m: string) => notes.push(m) } });

  it("starts it once for board_status in a repo set up for agent-fab, from a subdirectory too", { timeout: 30_000 }, async () => {
    const repo = gitRepo("calc", true);
    const notes: string[] = [];
    const first = (await tools.board_status!.execute("t", {}, undefined, undefined, ctx(join(repo, "src"), notes))).content[0]!.text;
    started.push(repo);
    assert.match(first, new RegExp(`Started the agent-fab daemon for ${repo}`));
    assert.match(first, /agent-fab calc/);
    assert.deepEqual(notes, [`agent-fab: started the daemon for ${repo}`]);
    assert.equal(await boardRunning(repo), true);

    const again = (await tools.board_status!.execute("t", {}, undefined, undefined, ctx(repo, notes))).content[0]!.text;
    assert.doesNotMatch(again, /Started the agent-fab daemon/);
    assert.equal(notes.length, 1);
  });

  it("starts nothing in a repo without .board, for another board named, or with AGENT_FAB_AUTOSTART=0", { timeout: 30_000 }, async () => {
    const plain = gitRepo("plain", false);
    const named = gitRepo("named", true);
    const notes: string[] = [];
    await tools.board_status!.execute("t", {}, undefined, undefined, ctx(plain, notes));
    await tools.board_status!.execute("t", { board: "work/app" }, undefined, undefined, ctx(named, notes));
    process.env.AGENT_FAB_AUTOSTART = "0";
    try {
      await tools.board_status!.execute("t", {}, undefined, undefined, ctx(named, notes));
    } finally {
      delete process.env.AGENT_FAB_AUTOSTART;
    }
    assert.deepEqual(notes, []);
    assert.equal(await boardRunning(plain), false);
    assert.equal(await boardRunning(named), false);
  });
});
