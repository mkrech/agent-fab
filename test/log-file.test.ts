import assert from "node:assert/strict";
import { type Dirent, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { MAX_LOG_FILE_BYTES, MAX_LOG_PENDING_BYTES, RunLogFile, appendLogData, logFileOf, readLogFile } from "../src/board/log-file.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors, LogEntry } from "../src/engine/types.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const daemons: Daemon[] = [];
after(async () => {
  for (const d of daemons) await d.stop("test end").catch(() => {});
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

const WORKFLOW = `digraph Log {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [prompt="Work on it"]
  start -> work -> exit
}`;

function managerWith(executors: () => Executors, workflow = WORKFLOW) {
  const repo = tempDir("agent-fab-log-file-");
  const path = join(repo, "log.dot");
  writeFileSync(path, workflow);
  const logs: string[] = [];
  const manager = new RunManager({ repo, noGit: true, executors, log: (line) => logs.push(line) });
  return { repo, path, manager, logs };
}


/** Executor whose first prompt logs, then waits until released or aborted */
function heldPrompt() {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const opened = new Promise<void>((resolve) => (started = resolve));
  const executors = (): Executors => ({
    async openSession(options) {
      started();
      return {
        async prompt() {
          options.onLog({ kind: "text", text: "before restart", append: true });
          await gate;
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          release();
        },
        async close() {},
      };
    },
    async runCommand() {
      return { exitCode: 0, output: "", timedOut: false };
    },
  });
  return { executors, release, opened };
}

describe("run logs on disk", () => {
  it("writes log entries to .board/runs/<id>.log.jsonl in batches within 2 seconds while the run works", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const opened = new Promise<void>((resolve) => (started = resolve));
    const { repo, path, manager } = managerWith(() => ({
      async openSession(options) {
        started();
        return {
          async prompt() {
            options.onLog({ kind: "info", text: "first output" });
            await gate;
            options.onLog({ kind: "info", text: "second output" });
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
    }));
    try {
      const state = await manager.createRun(path, "Batch", { task: "Batch" });
      await opened;
      const file = logFileOf(join(repo, ".board"), state.id);
      assert.equal(file, join(repo, ".board", "runs", `${state.id}.log.jsonl`));
      const start = Date.now();
      await waitFor(() => existsSync(file) && readFileSync(file, "utf8").includes("first output"), 2000);
      assert.ok(Date.now() - start <= 2000, "the log reaches disk within 2 seconds");
      const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { text: string });
      assert.ok(lines.some((e) => e.text.includes("first output")));
      release();
      await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
      await waitFor(() => readFileSync(file, "utf8").includes("second output"));
    } finally {
      release();
      await manager.shutdown();
    }
  });

  it("shows the saved log after a restart and continues it when the run is resumed", async () => {
    const first = heldPrompt();
    const repo = tempDir("agent-fab-log-resume-");
    const path = join(repo, "log.dot");
    writeFileSync(path, WORKFLOW);
    const manager = new RunManager({ repo, noGit: true, executors: first.executors });
    const state = await manager.createRun(path, "Resume log", { task: "Resume log" });
    await first.opened;
    await waitFor(() => manager.get(state.id)!.log.some((e) => e.text.includes("before restart")));
    const before = manager.get(state.id)!.log.map((e) => `${e.kind}:${e.text}`);
    await manager.shutdown();

    const file = logFileOf(join(repo, ".board"), state.id);
    assert.ok(existsSync(file), "the log file survived the shutdown");
    const second = new RunManager({
      repo,
      noGit: true,
      executors: () => ({
        async openSession(options) {
          return {
            async prompt() {
              options.onLog({ kind: "info", text: "after restart" });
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
      }),
    });
    second.loadPersisted();
    const loaded = second.get(state.id)!;
    assert.equal(loaded.log.map((e) => `${e.kind}:${e.text}`).join("\n"), before.join("\n"), "the saved log is loaded");
    await second.resume(state.id);
    await waitFor(() => second.get(state.id)?.state.status === "succeeded");
    const continued = second.get(state.id)!.log.map((e) => `${e.kind}:${e.text}`);
    assert.deepEqual(continued.slice(0, before.length), before);
    assert.ok(continued.some((entry) => entry.includes("after restart")), "the resumed run continues the saved log");
    await second.shutdown();
  });

  it("shows the saved log in a board after the daemon restarts and streams the resumed continuation", async () => {
    const first = heldPrompt();
    const repo = tempDir("agent-fab-log-daemon-");
    const path = join(repo, "log.dot");
    writeFileSync(path, WORKFLOW);
    const manager = new RunManager({ repo, noGit: true, executors: first.executors });
    const state = await manager.createRun(path, "Daemon log", { task: "Daemon log" });
    await first.opened;
    await waitFor(() => manager.get(state.id)!.log.some((e) => e.text.includes("before restart")));
    await manager.shutdown();

    const resumed = new RunManager({
      repo,
      noGit: true,
      executors: () => ({
        async openSession(options) {
          return {
            async prompt() {
              options.onLog({ kind: "info", text: "after restart" });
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
      }),
    });
    const d = await startDaemon({ repo, manager: resumed, socket: socketPath(repo, tempDir("agent-fab-sock-")), idleMs: 0, log: () => {} });
    daemons.push(d);
    const board = await RemoteBoard.connect(d.control.path);
    try {
      const stop = board.watch(state.id);
      await waitFor(() => board.get(state.id)!.log.some((e) => e.text.includes("before restart")));
      await board.resume(state.id);
      await waitFor(() => board.get(state.id)?.state.status === "succeeded");
      await waitFor(() => board.get(state.id)!.log.some((e) => e.text.includes("after restart")));
      stop();
    } finally {
      board.close();
    }
  });

  it("reads the lines before a cut-off last line and starts a new line after it", () => {
    const repo = tempDir("agent-fab-log-cut-");
    const runs = join(repo, ".board", "runs");
    mkdirSync(runs, { recursive: true });
    const saved = { id: "abc", status: "interrupted", history: [], stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(runs, "abc.json"), JSON.stringify(saved));
    const file = logFileOf(join(repo, ".board"), "abc");
    const first = { t: 1, nodeId: "work", kind: "text", text: "first" };
    const second = { t: 2, nodeId: "work", kind: "info", text: "second" };
    writeFileSync(file, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n{"t":3,"nodeId":"work","kind":"info","text":"cut`);
    const manager = new RunManager({ repo });
    manager.loadPersisted();
    assert.deepEqual(manager.get("abc")!.log.map((e) => e.text), ["first", "second"]);

    // a resumed run adds a new line after the cut-off one, so the new entry is readable too
    const writer = new RunLogFile(file, "abc", () => {});
    writer.append({ t: 3, nodeId: "work", kind: "info", text: "after" });
    writer.close();
    assert.deepEqual(readLogFile(file).map((e) => e.text), ["first", "second", "after"]);
    const again = new RunManager({ repo });
    again.loadPersisted();
    assert.deepEqual(again.get("abc")!.log.map((e) => e.text), ["first", "second", "after"]);
  });

  it("keeps the log file below about 10 MB and drops the oldest part when it is full", () => {
    assert.equal(MAX_LOG_FILE_BYTES, 10 * 1024 * 1024);
    const dir = tempDir("agent-fab-log-cap-");
    const file = logFileOf(join(dir, ".board"), "cap");
    const writer = new RunLogFile(file, "cap", () => {}, { maxBytes: 2000, flushMs: 5 });
    const entry = (i: number): LogEntry => ({ t: i, nodeId: "work", kind: "info", text: `${i}:${"x".repeat(150)}` });
    for (let i = 0; i < 20; i++) writer.append(entry(i));
    writer.flush();
    for (let i = 20; i < 40; i++) writer.append(entry(i));
    writer.close();
    const size = readFileSync(file).length;
    assert.ok(size <= Math.floor(2000 * 0.8), `${size} bytes, trimmed below the watermark`);
    const entries = readLogFile(file);
    assert.ok(entries.some((e) => e.text.startsWith("39:")), "the newest part stays");
    assert.ok(!entries.some((e) => e.text.startsWith("0:")), "the oldest part went");
  });

  it("truncates a single log entry that alone is over the file limit", () => {
    const dir = tempDir("agent-fab-log-big-");
    const file = join(dir, "big.log.jsonl");
    const big = { t: 1, nodeId: "work", kind: "text", text: `START-${"a".repeat(5000)}-END` };
    appendLogData(file, `${JSON.stringify(big)}\n`, 1000);
    const size = readFileSync(file).length;
    assert.ok(size <= 1000, `${size} bytes`);
    const entries = readLogFile(file);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!.text, /-END$/);
    assert.ok(!entries[0]!.text.includes("START-"));
  });

  it("keeps the log when a run is merged or delivered, and deletes it when discarded", async () => {
    const { repo, path, manager } = managerWith(() => ({
      async openSession(options) {
        return {
          async prompt() {
            options.onLog({ kind: "text", text: "finished" });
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
    }));
    const run = async (title: string) => {
      const state = await manager.createRun(path, title, { task: title });
      await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
      const file = logFileOf(join(repo, ".board"), state.id);
      assert.ok(existsSync(file));
      return { id: state.id, file };
    };
    const merged = await run("merged");
    await manager.merge(merged.id);
    assert.ok(existsSync(merged.file), "merged keeps the log");

    const delivered = await run("delivered");
    await manager.discard(delivered.id, "delivered");
    assert.ok(existsSync(delivered.file), "delivered keeps the log");

    const discarded = await run("discarded");
    await manager.discard(discarded.id);
    assert.ok(!existsSync(discarded.file), "discarded deletes the log");
  });

  it("does not list log files as runs or broken run files", () => {
    const repo = tempDir("agent-fab-log-scan-");
    const runs = join(repo, ".board", "runs");
    mkdirSync(runs, { recursive: true });
    const saved = { id: "abc", status: "interrupted", history: [], stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(runs, "abc.json"), JSON.stringify(saved));
    writeFileSync(join(runs, "abc.log.jsonl"), `${JSON.stringify({ t: 1, nodeId: "work", kind: "info", text: "saved" })}\n`);
    writeFileSync(join(runs, "broken.log.jsonl"), '{"t":2,"nodeId":"work","kind":"info","text":"cut');
    const logs: string[] = [];
    const manager = new RunManager({ repo, log: (line) => logs.push(line) });
    manager.loadPersisted();
    assert.deepEqual(manager.list().map((s) => s.id), ["abc"]);
    assert.deepEqual(manager.unreadableRuns(), []);
    assert.deepEqual(logs, []);
    assert.deepEqual(manager.get("abc")!.log.map((e) => e.text), ["saved"]);
  });

  it("keeps the run going when a log write fails and logs it once until a write succeeds again", async () => {
    let start!: () => void;
    let started!: () => void;
    const go = new Promise<void>((resolve) => (start = resolve));
    const opened = new Promise<void>((resolve) => (started = resolve));
    const { repo, path, manager, logs } = managerWith(() => ({
      async openSession(options) {
        started();
        return {
          async prompt() {
            await go;
            options.onLog({ kind: "info", text: "one" });
            await sleep(1100);
            options.onLog({ kind: "info", text: "two" });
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
    }));
    const state = await manager.createRun(path, "Failed log write", { task: "Failed log write" });
    try {
      await opened;
      const runs = join(repo, ".board", "runs");
      rmSync(runs, { recursive: true, force: true });
      writeFileSync(runs, "not a directory");
      logs.length = 0;
      start();
      await waitFor(() => manager.get(state.id)?.state.status === "succeeded");
      const failedLogs = logs.filter((line) => /could not write log/.test(line));
      assert.equal(failedLogs.length, 1, logs.join("\n"));
      assert.match(failedLogs[0]!, new RegExp(`could not write log of run ${state.id}`));
      assert.equal(manager.get(state.id)!.state.status, "succeeded", "the failed write did not end the run");

      // writing works again: the buffered entries are written on a retry, without another error
      rmSync(runs, { recursive: true, force: true });
      mkdirSync(runs, { recursive: true });
      const file = logFileOf(join(repo, ".board"), state.id);
      await waitFor(() => existsSync(file) && readFileSync(file, "utf8").includes("two"), 3000);
      const saved = readLogFile(file).map((e) => e.text);
      assert.ok(saved.includes("one"), saved.join("\n"));
      assert.ok(saved.includes("two"), saved.join("\n"));
      assert.equal(logs.filter((line) => /could not write log/.test(line)).length, 1);
    } finally {
      const runs = join(repo, ".board", "runs");
      rmSync(runs, { recursive: true, force: true });
      mkdirSync(runs, { recursive: true });
      await manager.shutdown();
    }
  });

  it("caps buffered entries while writes keep failing and writes the newest ones when writing works again", async () => {
    const dir = tempDir("agent-fab-log-pending-");
    const blocked = join(dir, "blocked");
    const file = join(blocked, "run.log.jsonl");
    writeFileSync(blocked, "not a directory");
    const reports: string[] = [];
    const writer = new RunLogFile(file, "run", (message) => reports.push(message), { flushMs: 20 });
    try {
      for (let i = 0; i < 40; i++) writer.append({ t: i, nodeId: "work", kind: "info", text: `${i}:${"x".repeat(50_000)}` });
      assert.equal(reports.length, 1, "the failure is reported once");
      await sleep(70);
      assert.equal(reports.length, 1, "retries do not repeat the message");
      const pendingBytes = (writer as unknown as { pendingBytes: number }).pendingBytes;
      assert.ok(pendingBytes <= MAX_LOG_PENDING_BYTES, `${pendingBytes} bytes buffered`);

      rmSync(blocked, { force: true });
      mkdirSync(blocked);
      await waitFor(() => existsSync(file), 2000);
      writer.close();
      const entries = readLogFile(file);
      assert.ok(entries.some((e) => e.text.startsWith("39:")), "the newest buffered entry is written");
      assert.ok(!entries.some((e) => e.text.startsWith("0:")), "the oldest buffered entries were dropped");
      assert.equal(reports.length, 1);
    } finally {
      writer.close();
    }
  });

  it("deletes old logs of merged and delivered runs and logs without a run file when the daemon starts, but keeps run files and logs of runs on the board", async () => {
    const repo = tempDir("agent-fab-log-cleanup-");
    const runs = join(repo, ".board", "runs");
    mkdirSync(runs, { recursive: true });
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const writeRun = (id: string, extra: Record<string, unknown> = {}) =>
      writeFileSync(join(runs, `${id}.json`), JSON.stringify({ id, title: id, status: "succeeded", history: [], stats: { tokens: 0, cost: 0 }, ...extra }));
    const writeLog = (id: string) =>
      writeFileSync(join(runs, `${id}.log.jsonl`), `${JSON.stringify({ t: 1, nodeId: "work", kind: "info", text: id })}\n`);

    writeRun("old-merged", { merged: true, closed: "merged", finishedAt: now - 31 * DAY });
    writeRun("old-delivered", { merged: true, closed: "delivered", finishedAt: now - 40 * DAY });
    writeRun("old-legacy", { merged: true, finishedAt: now - 31 * DAY });
    writeRun("new-merged", { merged: true, closed: "merged", finishedAt: now - 29 * DAY });
    writeRun("old-on-board", { status: "succeeded", finishedAt: now - 100 * DAY });
    writeRun("old-interrupted", { status: "interrupted", finishedAt: now - 100 * DAY });
    for (const id of ["old-merged", "old-delivered", "old-legacy", "new-merged", "old-on-board", "old-interrupted", "orphan"]) writeLog(id);

    const manager = new RunManager({ repo, noGit: true });
    const d = await startDaemon({ repo, manager, socket: socketPath(repo, tempDir("agent-fab-sock-")), idleMs: 0, log: () => {} });
    daemons.push(d);
    try {
      for (const id of ["old-merged", "old-delivered", "old-legacy", "orphan"]) {
        assert.ok(!existsSync(join(runs, `${id}.log.jsonl`)), `${id} log is deleted`);
        if (id !== "orphan") assert.ok(existsSync(join(runs, `${id}.json`)), `${id} run file stays`);
      }
      for (const id of ["new-merged", "old-on-board", "old-interrupted"]) {
        assert.ok(existsSync(join(runs, `${id}.log.jsonl`)), `${id} log is kept`);
        assert.ok(existsSync(join(runs, `${id}.json`)), `${id} run file stays`);
      }
    } finally {
      await d.stop("test end").catch(() => {});
    }
  });

  it("writes the demo's log files only inside its temporary directory", async () => {
    const { createDemoManager } = await import("../src/demo.ts");
    const isolated = tempDir("agent-fab-demo-isolated-");
    const tmp = join(isolated, "tmp");
    const cwd = join(isolated, "cwd");
    mkdirSync(tmp, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const oldTmp = process.env.TMPDIR;
    const oldCwd = process.cwd();
    process.env.TMPDIR = tmp;
    process.chdir(cwd);
    const startedAt = Date.now();
    let manager: RunManager | undefined;
    try {
      manager = createDemoManager();
      const repo = realpathSync(manager.repo);
      assert.ok(repo.startsWith(`${realpathSync(tmp)}${sep}`), "the demo repo is in the temporary directory");
      await waitFor(() => filesUnder(join(manager!.repo, ".board", "runs"), (name) => name.endsWith(".log.jsonl")).length > 0, 5000);
      const logs = filesUnder(isolated, (name) => name.endsWith(".log.jsonl"));
      assert.ok(logs.length > 0, "the demo wrote a log file");
      for (const file of logs) assert.ok(realpathSync(file).startsWith(`${repo}${sep}`), `${file} is inside the demo's temporary repo`);
      assert.deepEqual(filesUnder(cwd, (name) => name.endsWith(".log.jsonl")), [], "nothing in the working directory");
    } finally {
      // let the demo's delayed starts fire too before shutting them down
      const left = 1700 - (Date.now() - startedAt);
      if (left > 0) await sleep(left);
      await manager?.shutdown().catch(() => {});
      process.chdir(oldCwd);
      if (oldTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = oldTmp;
    }
  });
});

/** Files under `dir` whose name matches, recursively; none if it is not there */
function filesUnder(dir: string, match: (name: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (match(entry.name)) found.push(path);
    }
  };
  walk(dir);
  return found;
}
