// The opencode plugin against real control servers, loaded with a stand-in for opencode's context.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import plugin, { type OpencodeContext, type OpencodeTool } from "../opencode-plugin/server.ts";
import { RunManager } from "../src/board/manager.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-oc-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const savedSocketDir = process.env.PI_FAB_SOCKET_DIR;
const savedAutostart = process.env.PI_FAB_AUTOSTART;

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

/** Loads the plugin like opencode does and returns the tools it registered */
async function load(env: Record<string, string> = {}): Promise<Record<string, OpencodeTool>> {
  const tools: Record<string, OpencodeTool> = {};
  const ctx: OpencodeContext = {
    location: { directory: root },
    tool: {
      async transform(fn) {
        fn({ add: (tool) => (tools[tool.name] = tool) });
      },
    },
  };
  const saved = process.env.PI_FAB;
  if (env.PI_FAB) process.env.PI_FAB = env.PI_FAB;
  try {
    await plugin.setup(ctx);
  } finally {
    if (saved === undefined) delete process.env.PI_FAB;
    else process.env.PI_FAB = saved;
  }
  return tools;
}

before(async () => {
  process.env.PI_FAB_SOCKET_DIR = sockets;
  process.env.PI_FAB_AUTOSTART = "0";
  await board("abc123", "Work run");
});

after(async () => {
  for (const s of servers) await s.close();
  if (savedSocketDir === undefined) delete process.env.PI_FAB_SOCKET_DIR;
  else process.env.PI_FAB_SOCKET_DIR = savedSocketDir;
  if (savedAutostart === undefined) delete process.env.PI_FAB_AUTOSTART;
  else process.env.PI_FAB_AUTOSTART = savedAutostart;
  rmSync(root, { recursive: true, force: true });
});

describe("opencode plugin", () => {
  it("is called pi-fab and registers board_status with a JSON schema", async () => {
    assert.equal(plugin.id, "pi-fab");
    const tools = await load();
    assert.deepEqual(Object.keys(tools), ["board_status"]);
    assert.equal((tools.board_status!.input as { type: string }).type, "object");
  });

  it("board_status shows the running boards and their runs", async () => {
    const { content } = await (await load()).board_status!.execute({}, {});
    assert.match(content, /pi-fab app · .* 1 run\(s\)/);
    assert.match(content, /#abc123 \[Merge\] Work run/);
  });

  it("board_status narrows to one run, and names the boards when none matches", async () => {
    const tools = await load();
    assert.match((await tools.board_status!.execute({ run: "#abc123" }, {})).content, /Work run/);
    assert.match((await tools.board_status!.execute({ board: "nope" }, {})).content, /No running pi-fab matches "nope"\. Running: app/);
  });

  it("registers nothing in opencode sessions that pi-fab started itself", async () => {
    assert.deepEqual(await load({ PI_FAB: "1" }), {});
  });
});
