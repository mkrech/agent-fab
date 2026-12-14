// The autopilot from pi and opencode (board_auto_*, board_status) through a real daemon, and the
// daemon keeping the Mac awake while a pass runs. Real git, a fake agent that implements a ticket
// and resolves it as implement-ticket does.

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/agent-fab.ts";
import type { AutoPass } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type Daemon, keepAwake, startDaemon } from "../src/daemon.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

interface Ctx {
  hasUI: boolean;
  cwd?: string;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}
interface Tool {
  execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: Ctx): Promise<{ content: { type: string; text: string }[] }>;
}

const WORKFLOW = `digraph ImplementTicket {
  graph [goal="Implement the ticket {{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  start -> implement -> exit
}`;
const ticket = (number: string, title: string, status = "ready-for-agent", blockedBy = "None") =>
  `# ${number}: ${title}\n\n**Blocked by:** ${blockedBy}\n**Status:** ${status}\n`;

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-auto-tools-")));
const sockets = join(root, "sockets");
const repo = join(root, "app");
const tools: Record<string, Tool> = {};
const saved = { socketDir: process.env.AGENT_FAB_SOCKET_DIR, autostart: process.env.AGENT_FAB_AUTOSTART };
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
let daemon: Daemon;

/** Fake agent: writes done-<NN>.txt and resolves the ticket in the run's worktree */
const executors = (_run: RunState): Executors => ({
  async openSession(options) {
    return {
      async prompt(text: string) {
        const path = /(\.scratch\/\S+\.md)/.exec(text)?.[1];
        if (path) {
          writeFileSync(join(options.cwd, `done-${/\/(\d+)-[^/]*$/.exec(path)![1]}.txt`), "done\n");
          const file = join(options.cwd, path);
          writeFileSync(file, readFileSync(file, "utf8").replace(/\*\*Status:\*\* .*/, "**Status:** resolved"));
        }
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

const confirming = (answer: boolean, asked: string[] = []): Ctx => ({
  hasUI: true,
  cwd: repo,
  ui: {
    async confirm(title, message) {
      asked.push(`${title}\n${message}`);
      return answer;
    },
  },
});
const call = async (tool: string, params: Record<string, unknown>, ctx: Ctx = confirming(true)) =>
  (await tools[tool]!.execute("t", params, undefined, undefined, ctx)).content[0]!.text;

async function settled(id: string): Promise<AutoPass> {
  const start = Date.now();
  while (daemon.auto.get(id)!.status === "running") {
    if (Date.now() - start > 20_000) throw new Error("pass still running");
    await new Promise((r) => setTimeout(r, 25));
  }
  return daemon.auto.get(id)!;
}

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  process.env.AGENT_FAB_AUTOSTART = "0";
  extension({ on() {}, registerCommand() {}, registerTool: (t: Tool & { name: string }) => (tools[t.name] = t) } as never);
  const files: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/implement-ticket.dot": WORKFLOW,
    ".scratch/calc/issues/01-add.md": ticket("01", "Add"),
    ".scratch/calc/issues/02-sub.md": ticket("02", "Sub", "ready-for-agent", "01"),
    ".scratch/calc/issues/03-docs.md": ticket("03", "Docs", "ready-for-human"),
    ".scratch/misc/issues/01-misc.md": ticket("01", "Misc"),
  };
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const manager = new RunManager({ repo, executors });
  daemon = await startDaemon({ repo, manager, socket: socketPath(repo, sockets), idleMs: 0, log: () => {} });
});

after(async () => {
  await daemon?.stop("test");
  for (const [key, value] of [["AGENT_FAB_SOCKET_DIR", saved.socketDir], ["AGENT_FAB_AUTOSTART", saved.autostart]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("autopilot tools", () => {
  it("board_auto_start shows the plan and asks; board_status shows the pass; board_auto_merge takes it over", async () => {
    const asked: string[] = [];
    assert.equal(await call("board_auto_start", { feature: "calc" }, confirming(false, asked)), "The user declined to start the autopilot over calc.");
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /^Start autopilot\?\napp: autopilot over calc, one ticket after another \(if each succeeds\):\n {2}01 Add\n {2}02 Sub\nNot run:\n {2}03 Docs: Status ready-for-human, not ready-for-agent\n/);
    assert.match(asked[0]!, /new branch auto\/calc-<date> made from main; main and the checkout stay as they are\./);
    assert.match(asked[0]!, /ends after 10 ticket\(s\) or 8 h/);
    assert.equal(daemon.auto.list().length, 0, "nothing started");
    await assert.rejects(call("board_auto_start", { feature: "calc" }, { hasUI: false, cwd: repo, ui: { confirm: async () => true } }), /needs the user's confirmation/);

    const started = await call("board_auto_start", { feature: "calc", maxTickets: 5 });
    assert.match(started, /^Started autopilot pass (\w+) over calc on app: branch auto\/calc-\d{4}-\d\d-\d\d; ticket 01 runs as #\w+\.$/);
    const pass = await settled(daemon.auto.list()[0]!.id);
    assert.equal(pass.status, "finished");

    const status = await call("board_status", {});
    assert.match(status, new RegExp(`  Autopilot\\n  pass ${pass.id} calc: finished, 2 merged on ${pass.branch}, 1 skipped\\n    no ready ticket left\\n    01 Add: merged\\n    02 Sub: merged\\n    03 Docs: skipped: Status ready-for-human, not ready-for-agent`));
    await assert.rejects(call("board_auto_stop", {}), /No running autopilot pass on the running boards/);
    await assert.rejects(call("board_auto_resume", { pass: pass.id }), /is finished: start a new one/);

    const mergeAsked: string[] = [];
    assert.match(await call("board_auto_merge", {}, confirming(false, mergeAsked)), /^The user declined: pass \w+ is unchanged\.$/);
    assert.equal(mergeAsked[0], `Merge autopilot branch?\napp: Merge ${pass.branch} into main with --no-ff, then delete ${pass.branch}. Its tickets:\n  01 Add\n  02 Sub`);
    assert.equal(await call("board_auto_merge", {}), `Merged ${pass.branch} (2 ticket(s)) into main on app and deleted the branch.`);
    assert.equal(readFileSync(join(repo, "done-02.txt"), "utf8"), "done\n", "main is checked out: the checkout has the work");
    assert.match(readFileSync(join(repo, ".scratch/calc/issues/01-add.md"), "utf8"), /Status:\*\* resolved/);
    assert.equal(git("branch", "--list", pass.branch), "");
    assert.match(git("log", "-1", "--format=%s"), new RegExp(`^agent-fab: autopilot calc \\(2 ticket\\(s\\), pass ${pass.id}\\)$`));
    assert.equal(git("status", "--porcelain"), "");
    await assert.rejects(call("board_auto_merge", { pass: pass.id }), /was merged already/);
    assert.match(await call("board_status", {}), new RegExp(`pass ${pass.id} calc: merged into main, 2 merged`));

    // nothing left in calc now that main has it
    assert.match(await call("board_auto_start", { feature: "calc" }), /^Nothing for the autopilot in calc on app: no ready ticket\.\n {2}03 Docs: Status ready-for-human/);
  });

  it("board_auto_discard drops a pass's branch; merge refuses a pass that merged nothing", async () => {
    await call("board_auto_start", { feature: "misc" });
    const pass = await settled(daemon.auto.list()[0]!.id);
    assert.equal(pass.feature, "misc");
    const main = git("rev-parse", "main");
    const asked: string[] = [];
    assert.equal(await call("board_auto_discard", { pass: pass.id }, confirming(true, asked)), `Deleted ${pass.branch} on app; nothing was merged.`);
    assert.match(asked[0]!, /^Discard autopilot branch\?\napp: Delete auto\/misc-[\d-]+; nothing is merged, and these tickets stay open:\n {2}01 Misc$/);
    assert.equal(git("rev-parse", "main"), main);
    assert.equal(git("branch", "--list", pass.branch), "");
    await assert.rejects(daemon.auto.merge(pass.id), /was discarded already/);
  });
});

describe("a daemon without the autopilot", () => {
  it("is named as older instead of answering Unknown method", async () => {
    const path = join(root, "old.sock");
    const server = createServer((socket) =>
      socket.on("data", (data) => {
        for (const line of data.toString().split("\n").filter(Boolean)) {
          const { id, method } = JSON.parse(line) as { id: number; method: string };
          socket.write(`${JSON.stringify({ id, error: { message: `Unknown method: ${method}` } })}\n`);
        }
      }),
    );
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const client = await BoardClient.connect(path);
    try {
      await assert.rejects(client.autoPreview("calc"), /^Error: This board's daemon runs an agent-fab without the autopilot: agent-fab stop \(once no run is active\), then agent-fab/);
      assert.deepEqual(await client.autoList(), []);
    } finally {
      client.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("keepAwake", () => {
  /** A fake caffeinate: records its arguments and whether it was killed */
  const fakeSpawn = (started: { args: string[]; killed: boolean }[]) => (command: string, args: string[]) => {
    assert.equal(command, "caffeinate");
    const entry = { args, killed: false };
    started.push(entry);
    const child = new EventEmitter() as ChildProcess;
    child.kill = () => {
      entry.killed = true;
      return true;
    };
    return child;
  };
  const fakePilot = () => {
    const listeners = new Set<() => void>();
    const pilot = { active: undefined as unknown, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)) };
    return { pilot, set: (active: boolean) => ((pilot.active = active ? {} : undefined), listeners.forEach((l) => l())) };
  };

  it("runs caffeinate -i -w <pid> on macOS while a pass runs, and only then", () => {
    const started: { args: string[]; killed: boolean }[] = [];
    const { pilot, set } = fakePilot();
    const stop = keepAwake(pilot as never, { platform: "darwin", setting: undefined, spawn: fakeSpawn(started) });
    set(false);
    assert.equal(started.length, 0);
    set(true);
    set(true);
    assert.deepEqual(started, [{ args: ["-i", "-w", String(process.pid)], killed: false }], "one caffeinate for the pass");
    set(false);
    assert.equal(started[0]!.killed, true);
    set(true);
    stop();
    assert.equal(started.length, 2);
    assert.equal(started[1]!.killed, true, "stopping the daemon ends it too");
  });

  it("tries caffeinate once when it cannot start", () => {
    let spawned = 0;
    const { pilot, set } = fakePilot();
    const logged: string[] = [];
    const failing = () => {
      spawned++;
      const child = new EventEmitter() as ChildProcess;
      child.kill = () => true;
      queueMicrotask(() => child.emit("error", new Error("spawn caffeinate ENOENT")));
      return child;
    };
    keepAwake(pilot as never, { platform: "darwin", spawn: failing, log: (m) => logged.push(m) });
    set(true);
    return new Promise<void>((resolve) =>
      setImmediate(() => {
        set(true);
        set(false);
        set(true);
        assert.equal(spawned, 1);
        assert.ok(logged.includes("caffeinate: spawn caffeinate ENOENT; the Mac may sleep during the autopilot"));
        resolve();
      }),
    );
  });

  it("does nothing elsewhere or with AGENT_FAB_CAFFEINATE=0", () => {
    for (const options of [{ platform: "linux" as const }, { platform: "darwin" as const, setting: "0" }]) {
      const started: { args: string[]; killed: boolean }[] = [];
      const { pilot, set } = fakePilot();
      keepAwake(pilot as never, { ...options, spawn: fakeSpawn(started) });
      set(true);
      assert.equal(started.length, 0);
    }
  });
});

