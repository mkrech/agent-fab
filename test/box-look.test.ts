// Looking into a run's box: a shell in the box and files copied out of it, with the box for the
// tests; what the shell changes is committed before a diff or merge, and what leaves the box is safe.

import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { parseCli, runCli } from "../src/cli.ts";
import { BoardClient } from "../src/control/client.ts";
import { formatRun } from "../src/control/board-tools.ts";
import { startControlServer } from "../src/control/server.ts";
import { startDaemon } from "../src/daemon.ts";
import { filesOf } from "../src/engine/state.ts";
import { summarizeRun } from "../src/control/protocol.ts";
import type { AgentBackend, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { safeLinkTarget, safeParts, writeBoxFiles } from "../src/exec/box-files.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { runKeys } from "../src/tui/list-view.ts";
import { handleCommonRunKeys } from "../src/tui/run-keys.ts";
import { createTestBox, type TestBox } from "./box.ts";
import { git, makeRepo, strip, tempDir, waitFor } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  check [script="echo checked >> checks.txt"]
  start -> implement -> check -> exit [condition="outcome=succeeded"]
}`;

const REPO_FILES = {
  "calc.txt": "add\n",
  ".gitignore": "*.log\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/implement-ticket.dot": WORKFLOW.replace("inputs.task", "inputs.ticket"),
  ".scratch/feat/issues/01-one.md": "# 01: One\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] done\n",
};

type Act = (cwd: string, options: LlmSessionOptions) => Promise<void> | void;

function agent(act: Act): AgentBackend {
  return {
    id: "fake",
    async openSession(options) {
      return {
        async prompt() {
          await act(options.cwd, options);
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

function manager(repo: string, box: TestBox, backend: AgentBackend): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, killGraceMs: 200, sandboxProvider: box });
  managers.push(m);
  return m;
}

const start = (m: RunManager, title = "Task") => m.createRun(join(m.repo, ".board", "workflows", "mini.dot"), title, { task: title });

async function ended(m: RunManager, state: RunState): Promise<void> {
  await waitFor(() => state.status !== "running" && state.status !== "waiting", `run ${state.title} ends`);
  assert.equal(state.status, "succeeded", state.error ?? "no error");
  await m.get(state.id)?.finished;
}

/** A writable stream that collects what is written as text */
function collect(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
}

async function shell(m: RunManager, id: string, commands: string) {
  const { stdin, stdout, stderr, exit } = await m.openShell(id);
  const out = collect();
  stdout.pipe(out.stream);
  stderr.resume();
  stdin!.end(commands);
  return { ...(await exit), out: out.text() };
}

const frame = {
  u32: (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  },
  text: (value: string) => Buffer.concat([frame.u32(Buffer.byteLength(value)), Buffer.from(value)]),
  file(path: string, content: string, exec = false) {
    return Buffer.concat([Buffer.from("F"), frame.text(path), Buffer.from([exec ? 1 : 0]), ...(content ? [frame.text(content)] : []), frame.u32(0)]);
  },
  link(path: string, target: string) {
    return Buffer.concat([Buffer.from("L"), frame.text(path), frame.text(target)]);
  },
};

describe("a shell in a run's box", () => {
  it("opens a closed box for a finished run, and what changed there is in its diff and merge", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), "add\nagent\n")));
    const state = await start(m);
    await ended(m, state);
    assert.equal(box.live.size, 0, "the box is closed when the run ended");
    const opened = box.opened.length;

    const result = await shell(m, state.id, "printf 'by hand\\n' > hand.txt\nexit\n");
    assert.equal(result.code, 0);
    assert.equal(result.error, undefined);
    assert.equal(box.opened.length, opened + 1, "the closed box was opened for the shell");
    await waitFor(() => box.live.size === 0, "it is closed again afterwards");
    assert.equal(state.box?.open, true, "a later diff or merge looks into the box");
    assert.equal(readFileSync(join(box.work(state.id), "hand.txt"), "utf8"), "by hand\n");

    const diff = await m.diff(state.id);
    assert.match(diff, /hand\.txt/);
    assert.match(git(repo, "diff", "--name-only", "main", state.branch), /hand\.txt/);
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "hand.txt"), "utf8"), "by hand\n");
  });

  it("shares the box an agent works in, and shows what the shell writes", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const gate = Promise.withResolvers<void>();
    let working = false;
    const m = manager(repo, box, agent(async () => {
      working = true;
      await gate.promise;
    }));
    const state = await start(m);
    await waitFor(() => working, "the agent works");
    const opened = box.opened.length;
    const result = await shell(m, state.id, "pwd\necho while-working > during.txt\nexit\n");
    assert.equal(result.code, 0);
    assert.ok(result.out.includes("/sandbox/work") || result.out.includes(box.work(state.id)), result.out);
    assert.equal(box.opened.length, opened, "the open box was shared, not opened twice");
    assert.equal(readFileSync(join(box.work(state.id), "during.txt"), "utf8"), "while-working\n");
    gate.resolve();
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:during.txt`).trim(), "while-working");
  });

  it("shares a box that is still being opened, and keeps it marked open while a shell runs", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const gate = Promise.withResolvers<void>();
    const writeGate = Promise.withResolvers<void>();
    const open = box.open.bind(box);
    box.open = async (run) => {
      await gate.promise;
      return open(run);
    };
    const m = manager(repo, box, agent(async (cwd) => {
      await writeGate.promise;
      writeFileSync(join(cwd, "calc.txt"), "add\nagent\n");
    }));
    const state = await start(m);
    assert.equal(state.box?.made, undefined, "the box is still opening");
    const folder = join(tempDir("af-files-"), "during-open");
    const shellPromise = shell(m, state.id, "echo during-open\nexit\n");
    const filesPromise = m.files(state.id, folder);
    gate.resolve();
    const [result, written] = await Promise.all([shellPromise, filesPromise]);
    assert.equal(result.code, 0);
    assert.match(result.out, /during-open/);
    assert.deepEqual(written, { folder, leftOut: [] });
    assert.equal(readFileSync(join(folder, "calc.txt"), "utf8"), "add\n");
    writeGate.resolve();
    await ended(m, state);
    assert.equal(box.opened.length, 1, "shell and files shared the box the agent opened");

    const first = await m.openShell(state.id);
    const second = await m.openShell(state.id);
    await first.stop();
    assert.equal(state.box?.open, true, "the other shell still works in the box");
    writeFileSync(join(box.work(state.id), "second.txt"), "second\n");
    const diff = await m.diff(state.id);
    assert.match(diff, /second\.txt/);
    await second.stop();
    await waitFor(() => box.live.size === 0, "the box is closed after the last shell");
  });

  it("refuses a run without a box, naming its worktree, and a box that is gone", async () => {
    const repo = makeRepo(REPO_FILES);
    const none = new RunManager({ repo, backends: [agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n"))], checkModel: async () => {} });
    managers.push(none);
    const plain = await start(none);
    await ended(none, plain);
    await assert.rejects(shell(none, plain.id, "exit\n"), new RegExp(`worktree ${plain.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await assert.rejects(none.files(plain.id, join(tempDir("af-files-"), "out")), /worktree/);

    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), "add\nagent\n")));
    const state = await start(m);
    await ended(m, state);
    box.lose(state.id);
    const opened = box.opened.length;
    const folder = join(tempDir("af-files-"), "out");
    await assert.rejects(m.files(state.id, folder), /box is gone/);
    await assert.rejects(shell(m, state.id, "exit\n"), /box is gone/);
    assert.equal(box.opened.length, opened, "no new box takes the place of a gone one");
    assert.equal(existsSync(folder), false, "no folder is made for a gone box");
  });

  it("lets a run that goes on wait for an open shell, and says so in its log", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let turns = 0;
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), `turn ${++turns}\n`)));
    const state = await start(m);
    await ended(m, state);
    const open = await m.openShell(state.id);
    await m.returnRun(state.id, "again");
    const says = () => m.get(state.id)!.log.some((entry) => /a shell is open in the run's box/.test(entry.text));
    await waitFor(says, "the log says what the run waits for");
    assert.equal(turns, 1);
    await open.stop();
    await ended(m, state);
    assert.equal(turns, 2);
  });

  it("keeps an idle daemon alive", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent(() => {}));
    const state = await start(m);
    await ended(m, state);
    const open = await m.openShell(state.id);
    const daemon = await startDaemon({ repo, manager: m, socket: join(tempDir("af-sock-"), "s"), idleMs: 60, log: () => {} });
    let stopped = false;
    void daemon.stopped.then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(stopped, false);
    await open.stop();
    await daemon.stopped;
  });

  it("names the commands in a run's details and keys", () => {
    const state = {
      id: "abc123", title: "Task", status: "succeeded", box: {}, branch: "run/abc123", baseBranch: "main", sandbox: "openshell",
      history: [], visits: {}, context: {}, stats: { tokens: 0, cost: 0 }, createdAt: 0, updatedAt: 0,
    } as unknown as RunState;
    const detail = strip(renderDetail({ run: state, stageIndex: 0, scroll: 0, unvisited: [], now: 1 }, 180, 30));
    assert.match(detail, /agent-fab shell abc123/);
    assert.match(detail, /agent-fab files abc123/);
    const summary = summarizeRun(state, true);
    const formatted = formatRun(summary, true).join("\n");
    assert.match(formatted, /agent-fab shell abc123/);
    assert.match(formatted, /agent-fab files abc123/);
    assert.match(formatRun(summarizeRun(state, false), true).join("\n"), /in a box \(gone\)/);
    assert.equal(filesOf({ id: "abc123", box: { gone: true } }), "box (gone)", "no command that cannot work");
    assert.ok(runKeys(state).includes("S shell"));
    assert.ok(!runKeys({ ...state, box: { gone: true } } as unknown as RunState).includes("S shell"));
  });

  it("opens the shell on the board with S, and says why not without a box or with a gone one", () => {
    const boxed = {
      id: "abc123", title: "Task", status: "succeeded", box: {}, branch: "run/abc123", baseBranch: "main", worktree: "",
      history: [], visits: {}, context: {}, stats: { tokens: 0, cost: 0 }, createdAt: 0, updatedAt: 0,
    } as unknown as RunState;
    const calls: string[] = [];
    const host = (run: RunState) => ({
      manager: { get: (id: string) => (id === run.id ? { state: run } : undefined) },
      notify: (text: string, level?: string) => calls.push(`${level ?? "info"}: ${text}`),
      shell: (id: string) => calls.push(`shell:${id}`),
    });
    assert.equal(handleCommonRunKeys(host(boxed) as never, "S", boxed.id), true);
    assert.deepEqual(calls.splice(0), ["shell:abc123"]);
    const none = { ...boxed, box: undefined, worktree: "/tmp/app-run-abc123" } as unknown as RunState;
    assert.equal(handleCommonRunKeys(host(none) as never, "S", none.id), true);
    assert.match(calls.splice(0).join("\n"), /worktree \/tmp\/app-run-abc123/);
    const gone = { ...boxed, box: { gone: true } } as unknown as RunState;
    assert.equal(handleCommonRunKeys(host(gone) as never, "S", gone.id), true);
    assert.match(calls.splice(0).join("\n"), /box is gone/);
  });
});

describe("files out of a run's box", () => {
  it("brings committed and open files, without .git, ignored files or links that lead out", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), "add\nagent\n")));
    const state = await start(m);
    await ended(m, state);
    const work = box.work(state.id);
    writeFileSync(join(work, "calc.txt"), "add\nchanged by hand\n");
    writeFileSync(join(work, "new.txt"), "not committed\n");
    writeFileSync(join(work, "ignored.log"), "ignored\n");
    mkdirSync(join(work, "sub"), { recursive: true });
    writeFileSync(join(work, "sub", "deep.txt"), "deep\n");
    // a link that leads out of the box's files, and one that stays inside
    symlinkSync("/etc/passwd", join(work, "escape-link"));
    symlinkSync("calc.txt", join(work, "inside-link"));
    git(work, "init", "-q", "nested");
    writeFileSync(join(work, "nested", "own.txt"), "of another repo\n");

    const folder = join(tempDir("af-files-"), "out");
    const written = await m.files(state.id, folder);
    assert.equal(written.folder, folder);
    assert.deepEqual(written.leftOut.sort(), ["escape-link", "nested/"]);
    assert.equal(readFileSync(join(folder, "calc.txt"), "utf8"), "add\nchanged by hand\n");
    assert.equal(readFileSync(join(folder, "new.txt"), "utf8"), "not committed\n");
    assert.equal(readFileSync(join(folder, "sub", "deep.txt"), "utf8"), "deep\n");
    assert.equal(readFileSync(join(folder, "checks.txt"), "utf8"), "checked\n");
    assert.equal(existsSync(join(folder, "ignored.log")), false);
    assert.equal(existsSync(join(folder, ".git")), false);
    assert.equal(existsSync(join(folder, "escape-link")), false);
    assert.equal(readlinkSync(join(folder, "inside-link")), "calc.txt");
    // never into an existing folder
    writeFileSync(join(folder, "keep.txt"), "keep\n");
    await assert.rejects(m.files(state.id, folder), /already exists/);
    assert.equal(readFileSync(join(folder, "keep.txt"), "utf8"), "keep\n");
  });

  it("ignores names that lead out, .git, and links that lead out when the box sends them", async () => {
    const root = tempDir("af-unpack-");
    const frames = Buffer.concat([
      frame.file("good.txt", "ok\n"),
      frame.file("../escape.txt", "bad\n"),
      frame.file("/absolute.txt", "bad\n"),
      frame.file(".git/hooks/post-checkout", "#!/bin/sh\necho bad\n", true),
      frame.link("outside-link", "/etc/passwd"),
      frame.link("up-link", "../../escape.txt"),
      frame.link("inside-link", "good.txt"),
      frame.link("through", "."),
      // each step of these looks harmless, but .. counts from where the link before it leads
      frame.file("s/k", ""),
      frame.link("p/q/d", "../../s"),
      frame.link("chain-link", "p/q/d/../../escape.txt"),
      frame.file("inside-link/through.txt", "bad\n"),
      frame.file("sub/also.txt", "yes\n"),
    ]);
    const leftOut = await writeBoxFiles(Readable.from([frames]), root);
    assert.deepEqual(leftOut, ["../escape.txt", "/absolute.txt", ".git/hooks/post-checkout", "outside-link", "up-link", "chain-link", "inside-link/through.txt"]);
    assert.ok(!lstatSync(join(root, "chain-link"), { throwIfNoEntry: false }));
    assert.equal(readFileSync(join(root, "good.txt"), "utf8"), "ok\n");
    assert.equal(readFileSync(join(root, "sub", "also.txt"), "utf8"), "yes\n");
    assert.equal(existsSync(join(root, ".git")), false);
    assert.equal(existsSync(join(root, "escape.txt")), false);
    assert.equal(existsSync(join(root, "absolute.txt")), false);
    assert.equal(existsSync(join(root, "outside-link")), false);
    assert.equal(existsSync(join(root, "up-link")), false);
    assert.equal(existsSync(join(root, "inside-link", "through.txt")), false);
    const st = lstatSync(join(root, "inside-link"));
    assert.ok(st.isSymbolicLink());
    assert.equal(readlinkSync(join(root, "inside-link")), "good.txt");
    assert.deepEqual(safeParts("a/b"), ["a", "b"]);
    for (const bad of ["", "/a", "../x", "a/../b", ".git/config", "a/.git/b"]) assert.equal(safeParts(bad), undefined, bad);
    assert.equal(safeLinkTarget(["dir", "link"], "../a"), true);
    assert.equal(safeLinkTarget(["dir", "link"], "./.././a/b"), true);
    for (const bad of ["../../a", "a/../b", "/a", "", ".git/hooks"]) assert.equal(safeLinkTarget(["dir", "link"], bad), false, bad);
    await assert.rejects(writeBoxFiles(Readable.from([frame.file("big.txt", "x".repeat(200))]), tempDir("af-unpack-"), 100), /larger than/);
  });

  it("brings the other files when one cannot be read, and says which is missing", { skip: process.getuid?.() === 0 }, async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent(() => {}));
    const state = await start(m);
    await ended(m, state);
    writeFileSync(join(box.work(state.id), "secret.txt"), "secret\n");
    chmodSync(join(box.work(state.id), "secret.txt"), 0);
    const { folder, leftOut } = await m.files(state.id, join(tempDir("af-files-"), "out"));
    assert.deepEqual(leftOut, ["secret.txt"]);
    assert.equal(readFileSync(join(folder, "calc.txt"), "utf8"), "add\n");
  });

  it("says what went wrong in the box and leaves no folder behind", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent(() => {}));
    const state = await start(m);
    await ended(m, state);
    writeFileSync(join(box.work(state.id), ".git", "index"), "broken");
    const folder = join(tempDir("af-files-"), "out");
    await assert.rejects(m.files(state.id, folder), /could not leave the run's box: .*index/s);
    assert.equal(existsSync(folder), false);
  });

  it("works through the command line and the daemon socket", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), "add\nagent\n")));
    const state = await start(m);
    await ended(m, state);
    const socket = join(tempDir("af-sock-"), "s");
    const server = await startControlServer(m, { path: socket, daemon: { onShutdown: () => {} } });
    try {
      const io = (extra: Partial<{ stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }> = {}) => {
        const out: string[] = [];
        const err: string[] = [];
        return {
          out: (text: string) => void out.push(text),
          err: (text: string) => void err.push(text),
          ...extra,
          texts: () => ({ out: out.join("\n"), err: err.join("\n") }),
        };
      };
      const connect = () => BoardClient.connect(socket);
      const folder = join(tempDir("af-files-"), "cli-out");
      const filesIo = io();
      assert.equal(await runCli(parseCli(["files", `#${state.id}`, folder]) as never, { connect, io: filesIo }), 0);
      assert.equal(filesIo.texts().out, folder);
      assert.equal(readFileSync(join(folder, "calc.txt"), "utf8"), "add\nagent\n");

      const out = collect();
      const err = collect();
      const shellIo = io({ stdin: Readable.from([Buffer.from("echo cli-shell\necho from-cli > cli.txt\nexit\n")]), stdout: out.stream, stderr: err.stream });
      assert.equal(await runCli(parseCli(["shell", state.id]) as never, { connect, io: shellIo }), 0);
      assert.match(out.text(), /cli-shell/);
      assert.equal(readFileSync(join(box.work(state.id), "cli.txt"), "utf8"), "from-cli\n");
      assert.equal(state.box?.open, true);
    } finally {
      await server.close();
    }
  });

  it("does not read ahead of a client that is slower than the shell", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent(() => {}));
    const state = await start(m);
    await ended(m, state);
    const path = join(tempDir("af-sock-"), "s");
    const server = await startControlServer(m, { path, daemon: { onShutdown: () => {} } });
    const socket = createConnection(path);
    try {
      const say = (method: string, params: object) => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
      say("shell_start", { run: state.id, session: "slow" });
      await new Promise((resolve) => socket.once("data", resolve));
      socket.pause();
      const written = join(box.work(state.id), "written.txt");
      say("shell_input", { session: "slow", data: Buffer.from("echo > begun.txt; head -c 30000000 /dev/zero; echo > written.txt\n").toString("base64") });
      await waitFor(() => existsSync(join(box.work(state.id), "begun.txt")), "the shell writes");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(existsSync(written), false, "the shell waits for the client");
      socket.resume();
      await waitFor(() => existsSync(written), "the shell goes on");
      socket.pause();
      say("shell_input", { session: "slow", data: Buffer.from("head -c 30000000 /dev/zero\n").toString("base64") });
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await server.close(); // also with a client that does not read
      socket.destroy();
    }
    await waitFor(() => box.live.size === 0, "the box is closed");
  });

  it("ends a shell when the connection closes, and stops one still opening", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "calc.txt"), "add\nagent\n")));
    const state = await start(m);
    await ended(m, state);
    const socket = join(tempDir("af-sock-"), "s");
    const server = await startControlServer(m, { path: socket, daemon: { onShutdown: () => {} } });
    try {
      const client = await BoardClient.connect(socket);
      try {
        const input = new PassThrough();
        const out = collect();
        const err = collect();
        const running = client.shell(state.id, { stdin: input, stdout: out.stream, stderr: err.stream });
        await waitFor(() => box.live.has(state.id), "the shell opened its box");
        input.write("echo ready\n");
        await waitFor(() => out.text().includes("ready"), "the shell answers");
        const interrupt = new AbortController();
        const other = client.shell(state.id, { stdin: new PassThrough(), stdout: out.stream, stderr: err.stream, signal: interrupt.signal });
        await new Promise((resolve) => setTimeout(resolve, 200));
        interrupt.abort();
        assert.notEqual((await other).code, 0, "^C on the board ends its shell, whatever runs in it");
        client.close();
        await assert.rejects(running, /closed the connection/);
        await waitFor(() => box.live.size === 0, "the shell's box closes with the connection");
      } finally {
        client.close();
      }

      const gate = Promise.withResolvers<void>();
      const open = box.open.bind(box);
      let opening = false;
      box.open = async (run) => {
        opening = true;
        await gate.promise;
        return open(run);
      };
      const client2 = await BoardClient.connect(socket);
      try {
        const starting = client2.request("shell_start", { run: state.id, session: "stopped-before-open" });
        await waitFor(() => opening, "the shell's box starts opening");
        await client2.request("shell_close", { session: "stopped-before-open" });
        gate.resolve();
        await assert.rejects(starting, /closed before it opened/);
        await waitFor(() => box.live.size === 0, "the shell does not stay in the box");
      } finally {
        client2.close();
      }
    } finally {
      await server.close();
    }
  });

  it("parses the commands and refuses wrong arguments", () => {
    assert.deepEqual(parseCli(["shell", "#abc"]), { name: "shell", json: false, run: "abc" });
    assert.deepEqual(parseCli(["files", "abc"]), { name: "files", json: false, run: "abc" });
    assert.deepEqual(parseCli(["files", "#abc", "out"]), { name: "files", json: false, run: "abc", folder: "out" });
    for (const args of [["shell"], ["shell", "a", "b"], ["files"], ["files", "a", "b", "c"], ["files", "a", " "]]) {
      assert.throws(() => parseCli(args), args.join(" "));
    }
  });
});
