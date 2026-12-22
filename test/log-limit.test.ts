import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MAX_LOG_BYTES, MAX_LOG_COMMAND_ENTRY, splitCommandEntry } from "../src/board/board.ts";
import { RunManager } from "../src/board/manager.ts";
import { socketPath, runDetails } from "../src/control/protocol.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import type { Executors } from "../src/engine/types.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const servers: ControlServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await sleep(10);
  }
}

const COMMAND_WORKFLOW = `digraph Log {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  run [script="emit"]
  start -> run -> exit
}`;

const AGENT_WORKFLOW = `digraph Agent {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [prompt="Work on it"]
  start -> work -> exit
}`;

const noAgent: Executors["openSession"] = async () => {
  throw new Error("no agent in this test");
};

function managerWith(executors: (repo: string) => Executors, workflow = COMMAND_WORKFLOW) {
  const repo = tempDir("agent-fab-log-");
  const path = join(repo, "log.dot");
  writeFileSync(path, workflow);
  return { repo, path, manager: new RunManager({ repo, noGit: true, executors: () => executors(repo) }) };
}

describe("bounded live log", () => {
  it("splits command output into entries of at most 16 KB that join to the original text", async () => {
    const output = Array.from({ length: 600 }, (_, i) => `${String(i).padStart(4, "0")} ${"y".repeat(95)}\n`).join("");
    const { manager, path } = managerWith(() => ({
      openSession: noAgent,
      async runCommand(options) {
        for (let i = 0; i < output.length; i += 37) options.onOutput(output.slice(i, i + 37));
        return { exitCode: 0, output, timedOut: false };
      },
    }));
    const state = await manager.createRun(path, "Log", { task: "Log" });
    await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
    const entries = manager.get(state.id)!.log.filter((e) => e.kind === "command");
    assert.ok(entries.length > 1, "output continues in new entries");
    for (const entry of entries) assert.ok(entry.text.length <= MAX_LOG_COMMAND_ENTRY, `entry has ${entry.text.length} characters`);
    assert.equal(entries.map((e) => e.text).join(""), `$ emit${output}`);
    for (const entry of entries.slice(1)) assert.equal(entry.text[0], "\n", "split at a line break, kept at the start of the next entry");
  });

  it("splits a single line longer than 16 KB without losing text", () => {
    const text = `${"a".repeat(MAX_LOG_COMMAND_ENTRY * 2 + 100)}\nend`;
    const chunks = splitCommandEntry(text);
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) assert.ok(chunk.length <= MAX_LOG_COMMAND_ENTRY);
    assert.equal(chunks.join(""), text);
  });

  it("does not split the agent's text, so its Markdown stays whole", async () => {
    const text = `${Array.from({ length: 4000 }, (_, i) => `word${i} `).join("")}\n\n**bold**`;
    assert.ok(text.length > MAX_LOG_COMMAND_ENTRY);
    const { manager, path } = managerWith(
      () => ({
        async openSession(options) {
          return {
            async prompt() {
              for (let i = 0; i < text.length; i += 13) options.onLog({ kind: "text", text: text.slice(i, i + 13), append: true });
              return { text, aborted: false };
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
      }),
      AGENT_WORKFLOW,
    );
    const state = await manager.createRun(path, "Agent", { task: "Agent" });
    await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
    const entries = manager.get(state.id)!.log.filter((e) => e.kind === "text");
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.text, text);
  });

  it("keeps a run's log below 2 MB, drops the oldest entries first and counts them", async () => {
    const line = `${"z".repeat(63)}\n`;
    const output = `START\n${line.repeat(Math.ceil((2.5 * 1024 * 1024) / line.length))}END\n`;
    assert.ok(output.length > MAX_LOG_BYTES);
    const { manager, path } = managerWith(() => ({
      openSession: noAgent,
      async runCommand(options) {
        for (let i = 0; i < output.length; i += 4096) options.onOutput(output.slice(i, i + 4096));
        return { exitCode: 0, output, timedOut: false };
      },
    }));
    const state = await manager.createRun(path, "Log", { task: "Log" });
    await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
    const run = manager.get(state.id)!;
    assert.ok((run.logDropped ?? 0) > 0, "old entries were dropped");
    const chars = run.log.reduce((n, e) => n + e.text.length, 0);
    assert.ok(chars <= MAX_LOG_BYTES, `${chars} characters kept`);
    assert.match(run.log.at(-1)!.text, /END/);
    assert.ok(!run.log.some((e) => e.text.includes("START\n")), "the oldest output is gone");
    const expected = splitCommandEntry(`$ emit${output}`);
    assert.equal(run.logDropped! + run.log.length, expected.length);
    assert.deepEqual(
      run.log.map((e) => e.text),
      expected.slice(expected.length - run.log.length),
      "the kept entries are the newest ones, with logDropped naming how many went before them",
    );
  });

  it("leaves command.output for later stages and agent-fab log unchanged", async () => {
    const output = `head\n${Array.from({ length: 1000 }, (_, i) => `line ${i} ${"w".repeat(40)}`).join("\n")}\nTAIL-MARKER\n`;
    assert.ok(output.length > MAX_LOG_COMMAND_ENTRY);
    const { manager, path } = managerWith(() => ({
      openSession: noAgent,
      async runCommand(options) {
        for (let i = 0; i < output.length; i += 500) options.onOutput(output.slice(i, i + 500));
        return { exitCode: 0, output, timedOut: false };
      },
    }));
    const state = await manager.createRun(path, "Log", { task: "Log" });
    await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
    const context = state.context["command.output"] as string;
    assert.equal(context, output.length > 20_000 ? output.slice(-20_000) : output);
    const details = runDetails(manager.get(state.id)!.state);
    assert.equal(details.commandOutput, `… (cut, ${context.length} characters in all)\n${context.slice(-8000)}`);
    assert.match(details.commandOutput ?? "", /TAIL-MARKER/);
  });

  it("sends less than 6 MB on one watching board's socket for 2 MB of command output in small chunks", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const output = `START\n${"abcd efgh ijkl mnop qrst uvwx yz0123456789\n".repeat(50_000)}FINAL-MARKER\n`;
    assert.ok(output.length > MAX_LOG_BYTES);
    const { repo, path, manager } = managerWith(() => ({
      openSession: noAgent,
      async runCommand(options) {
        await gate;
        for (let i = 0; i < output.length; i += 8192) {
          options.onOutput(output.slice(i, i + 8192));
          await sleep(8);
        }
        return { exitCode: 0, output, timedOut: false };
      },
    }));
    const server = await startControlServer(manager, {
      path: socketPath(repo, tempDir("agent-fab-sock-")),
      daemon: { onShutdown: () => {} },
    });
    servers.push(server);
    const state = await manager.createRun(path, "Log", { task: "Log" });
    const socket: Socket = createConnection(server.path);
    let bytes = 0;
    let buffer = "";
    const events: Record<string, unknown>[] = [];
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      buffer += chunk.toString("utf8");
      let i: number;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.event === "log") events.push(msg);
      }
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`${JSON.stringify({ id: 1, method: "watch_log", params: { run: state.id } })}\n`);
    await waitFor(() => events.length > 0, 5000);
    release();
    await waitFor(() => manager.get(state.id)?.state.status === "succeeded", 15_000);
    await waitFor(() => JSON.stringify(events.at(-1) ?? {}).includes("FINAL-MARKER"), 5000);
    socket.destroy();
    assert.ok(bytes < 6 * 1024 * 1024, `${bytes} bytes sent for ${output.length} characters of output`);
    const run = manager.get(state.id)!;
    assert.ok(run.log.reduce((n, e) => n + e.text.length, 0) <= MAX_LOG_BYTES);
  });

  it("aligns a late watcher's log with the daemon after old entries were dropped", async () => {
    let releaseFirst = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond = () => {};
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const line = `${"q".repeat(63)}\n`;
    const phase1 = `PHASE1\n${line.repeat(Math.ceil((2.3 * 1024 * 1024) / line.length))}`;
    const phase2 = `\nPHASE2-MARKER\n${line.repeat(1000)}END-PHASE2\n`;
    const { repo, path, manager } = managerWith(() => ({
      openSession: noAgent,
      async runCommand(options) {
        await first;
        for (let i = 0; i < phase1.length; i += 8192) options.onOutput(phase1.slice(i, i + 8192));
        await second;
        for (let i = 0; i < phase2.length; i += 8192) options.onOutput(phase2.slice(i, i + 8192));
        return { exitCode: 0, output: phase1 + phase2, timedOut: false };
      },
    }));
    const server = await startControlServer(manager, {
      path: socketPath(repo, tempDir("agent-fab-sock-")),
      daemon: { onShutdown: () => {} },
    });
    servers.push(server);
    const state = await manager.createRun(path, "Log", { task: "Log" });
    releaseFirst();
    await waitFor(() => (manager.get(state.id)?.logDropped ?? 0) > 0, 10_000);
    const board = await RemoteBoard.connect(server.path);
    try {
      const stop = board.watch(state.id);
      const daemonLog = () => manager.get(state.id)!.log.map((e) => e.text);
      const boardLog = () => board.get(state.id)!.log.map((e) => e.text);
      await waitFor(() => boardLog().join("\0") === daemonLog().join("\0"), 10_000);
      releaseSecond();
      await waitFor(() => manager.get(state.id)?.state.status === "succeeded", 10_000);
      await waitFor(() => boardLog().join("\0") === daemonLog().join("\0"), 10_000);
      assert.equal(boardLog().filter((t) => t.includes("PHASE2-MARKER")).length, 1, "the boundary entry is not duplicated");
      assert.equal(board.get(state.id)!.log.length, manager.get(state.id)!.log.length);
      stop();
    } finally {
      board.close();
    }
  });
});
