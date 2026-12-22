// The opencode plugin against real control servers, loaded with a stand-in for opencode's context.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { existsSync, readdirSync } from "node:fs";
import plugin, { type OpencodeContext, type OpencodeTool, type PermissionEvaluation, type PermissionRequest } from "../opencode-plugin/server.ts";
import { RunManager } from "../src/board/manager.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-oc-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const savedSocketDir = process.env.AGENT_FAB_SOCKET_DIR;
const savedAutostart = process.env.AGENT_FAB_AUTOSTART;

/** A board for repo <root>/app with one finished run */
async function board(runId: string, title: string): Promise<void> {
  const repo = join(root, "app");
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

interface Loaded {
  tools: Record<string, OpencodeTool>;
  /** Permission requests the tools made */
  asked: PermissionRequest[];
  /** The evaluate hook the plugin registered, if any */
  evaluate?: (e: PermissionEvaluation) => void;
  /** The hook before every tool call, if any */
  before?: (call: typeof toolCall & { tool: string; input: unknown }) => Promise<void>;
}

/** Loads the plugin like opencode does; allow: what the user answers to permission prompts */
async function load(env: Record<string, string> = {}, options?: Record<string, unknown>, allow = true): Promise<Loaded> {
  const loaded: Loaded = { tools: {}, asked: [] };
  const ctx: OpencodeContext = {
    location: { directory: join(root, "app") },
    ...(options ? { options } : {}),
    tool: {
      async transform(fn) {
        fn({ add: (tool) => (loaded.tools[tool.name] = tool) });
      },
      async hook(_name, callback) {
        loaded.before = callback;
      },
    },
    permission: {
      async assert(request) {
        loaded.asked.push(request);
        if (!allow) throw new Error("The user rejected permission to use this specific tool call.");
      },
      async hook(_name, callback) {
        loaded.evaluate = callback;
      },
    },
  };
  const saved = { agent: process.env.AGENT_FAB, old: process.env.PI_FAB };
  if (env.AGENT_FAB) process.env.AGENT_FAB = env.AGENT_FAB;
  else delete process.env.AGENT_FAB;
  if (env.PI_FAB) process.env.PI_FAB = env.PI_FAB;
  else delete process.env.PI_FAB;
  try {
    await plugin.setup(ctx);
  } finally {
    if (saved.agent === undefined) delete process.env.AGENT_FAB;
    else process.env.AGENT_FAB = saved.agent;
    if (saved.old === undefined) delete process.env.PI_FAB;
    else process.env.PI_FAB = saved.old;
  }
  return loaded;
}

const toolCall = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1" };

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  process.env.AGENT_FAB_AUTOSTART = "0";
  await board("abc123", "Work run");
});

after(async () => {
  for (const s of servers) await s.close();
  if (savedSocketDir === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
  else process.env.AGENT_FAB_SOCKET_DIR = savedSocketDir;
  if (savedAutostart === undefined) delete process.env.AGENT_FAB_AUTOSTART;
  else process.env.AGENT_FAB_AUTOSTART = savedAutostart;
  rmSync(root, { recursive: true, force: true });
});

describe("opencode plugin", () => {
  it("is called agent-fab and registers the board tools with JSON schemas", async () => {
    assert.equal(plugin.id, "agent-fab");
    const { tools } = await load();
    assert.deepEqual(Object.keys(tools), ["board_status", "board_answer", "board_start_ticket", "board_create_ticket", "board_merge", "board_discard", "board_cancel", "board_diff", "board_log", "board_update", "board_resume", "board_return", "board_steer", "board_deliver", "board_auto_start", "board_auto_stop", "board_auto_resume", "board_auto_merge", "board_auto_deliver", "board_auto_discard"]);
    for (const tool of Object.values(tools)) assert.equal((tool.input as { type: string }).type, "object", tool.name);
    assert.match(tools.board_answer!.description, /never decide a agent-fab gate on your own/, "guidelines are part of the description");
  });

  it("board_status shows the running boards and their runs", async () => {
    const { content } = await (await load()).tools.board_status!.execute({}, toolCall);
    assert.match(content, /agent-fab app · .* 1 run\(s\)/);
    assert.match(content, /#abc123 \[Merge\] Work run/);
  });

  it("board_status narrows to one run, and names the boards when none matches", async () => {
    const { tools } = await load();
    assert.match((await tools.board_status!.execute({ run: "#abc123" }, toolCall)).content, /Work run/);
    assert.match((await tools.board_status!.execute({ board: "nope" }, toolCall)).content, /No running agent-fab matches "nope"\. Running: app/);
  });

  it("board_answer answers on the board (here refused by it: the run has no question)", async () => {
    const { tools } = await load();
    await assert.rejects(tools.board_answer!.execute({ run: "abc123", choice: "A" }, toolCall), /Run abc123 has no open question/);
  });

  it("asks opencode for permission before writing a ticket, as action agent-fab (then the test board refuses: no git, no backlog)", async () => {
    const { tools, asked } = await load();
    await assert.rejects(tools.board_create_ticket!.execute({ title: "Power operation", criteria: ["2^10 is 1024"] }, toolCall), /This board has no backlog/);
    assert.equal(asked.length, 1);
    assert.deepEqual({ ...asked[0], metadata: undefined }, {
      sessionID: "ses_1",
      agent: "build",
      action: "agent-fab",
      resources: ["Create ticket: app"],
      metadata: undefined,
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    });
    assert.match(String(asked[0]!.metadata!.message), /Title: Power operation[\s\S]*- \[ \] 2\^10 is 1024/);
  });

  it("writes nothing when the user rejects the permission", async () => {
    const issues = () => (existsSync(join(root, "app", ".scratch")) ? readdirSync(join(root, "app", ".scratch"), { recursive: true }).length : 0);
    const before = issues();
    const { tools } = await load({}, undefined, false);
    await assert.rejects(tools.board_create_ticket!.execute({ title: "Rejected" }, toolCall), /rejected permission/);
    assert.equal(issues(), before);
  });

  it("asks nothing for a ticket that cannot start", async () => {
    const { tools, asked } = await load();
    await assert.rejects(tools.board_start_ticket!.execute({ ticket: "nope/99" }, toolCall), /No ticket nope\/99/);
    assert.deepEqual(asked, []);
  });

  it("asks before a shell command that acts through agent-fab, and stops it on a no", async () => {
    const { before, asked } = await load();
    const shell = (hook: typeof before, command: string) => hook!({ ...toolCall, tool: "shell", input: { command } });
    await shell(before, "cd /tmp &&\n  agent-fab merge abc123 --yes");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.action, "agent-fab");
    assert.deepEqual(asked[0]!.resources, ["Run command: cd /tmp && agent-fab merge abc123 --yes"]);
    assert.deepEqual(asked[0]!.source, { type: "tool", messageID: "msg_1", id: "call_1" });
    for (const command of ["agent-fab status", "npm test"]) await shell(before, command);
    for (const input of [undefined, null, { path: "x" }]) await before!({ ...toolCall, tool: "read", input });
    assert.equal(asked.length, 1);
    await assert.rejects(shell((await load({}, undefined, false)).before, "agent-fab start 03"), /rejected permission/);
  });

  it("turns opencode's default allow for agent-fab into ask, unless the option confirm is false", async () => {
    const { evaluate } = await load();
    const allowed: PermissionEvaluation = { action: "agent-fab", effect: "allow" };
    evaluate!(allowed);
    assert.equal(allowed.effect, "ask");
    const other: PermissionEvaluation = { action: "read", effect: "allow" };
    evaluate!(other);
    assert.equal(other.effect, "allow", "other actions untouched");
    const denied: PermissionEvaluation = { action: "agent-fab", effect: "deny" };
    evaluate!(denied);
    assert.equal(denied.effect, "deny");
    assert.equal((await load({}, { confirm: false })).evaluate, undefined);
  });

  it("registers nothing in opencode sessions that agent-fab started itself", async () => {
    const { tools, evaluate, before } = await load({ AGENT_FAB: "1" });
    assert.equal(before, undefined);
    assert.deepEqual(tools, {});
    assert.equal(evaluate, undefined);
  });

  it("no longer treats the old PI_FAB=1 marker as agent-fab's", async () => {
    const { tools } = await load({ PI_FAB: "1" });
    assert.ok(tools.board_status, "tools are registered");
  });
});
