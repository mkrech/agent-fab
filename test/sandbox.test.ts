// Contract tests every sandbox provider has to pass. They run for `none`, for a provider that
// only lives here and passes on no environment variables of the host, for the test box and, where
// it is set up, for the real one.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { openshellProvider } from "../src/exec/openshell-provider.ts";
import { pollUntil } from "../src/exec/openshell.ts";
import { stopProcessGroup } from "../src/exec/process-group.ts";
import { noneProvider, type Sandbox, type SandboxExit, type SandboxProcess, type SandboxSpawnOptions, type WorktreeProvider, type WorktreeRun } from "../src/exec/sandbox.ts";
import { DEFAULT_LIMITS } from "../src/exec/sandbox-env.ts";
import { createTestBox } from "./box.ts";
import { git, makeRepo, tempDir } from "./helpers.ts";
import { buildImage, execIn, SKIP_WITHOUT_BOX } from "./real-box.ts";

/** A second provider for the tests only: passes on no environment variables of the host */
function createBareProvider(): WorktreeProvider {
  return {
    id: "bare",
    async unavailable() {
      return undefined;
    },
    async open(run) {
      return {
        cwd: run.worktree,
        spawn(command, args, options: SandboxSpawnOptions = {}): SandboxProcess {
          const child = spawn(command, args, {
            cwd: run.worktree,
            env: { ...options.env },
            stdio: [options.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
            detached: true,
          }) as ChildProcess;
          let spawnError: Error | undefined;
          let settledStart = false;
          let resolveStarted: (result: { error?: Error }) => void = () => {};
          const started = new Promise<{ error?: Error }>((resolve) => {
            resolveStarted = (result) => {
              if (settledStart) return;
              settledStart = true;
              resolve(result);
            };
          });
          child.once("spawn", () => resolveStarted({}));
          let settledExit = false;
          let resolveExited: (result: SandboxExit) => void = () => {};
          const exited = new Promise<SandboxExit>((resolve) => {
            resolveExited = (result) => {
              if (settledExit) return;
              settledExit = true;
              resolve(result);
            };
          });
          child.once("error", (error) => {
            spawnError = error;
            resolveStarted({ error });
            resolveExited({ code: null, signal: null, error });
          });
          child.once("exit", (code, signal) => resolveExited({ code, signal }));
          const exit = new Promise<SandboxExit>((resolve) => {
            child.once("close", (code, signal) => resolve({ code, signal, ...(spawnError ? { error: spawnError } : {}) }));
          });
          return {
            stdin: child.stdin ?? null,
            stdout: child.stdout!,
            stderr: child.stderr!,
            ...(child.pid !== undefined ? { pid: child.pid } : {}),
            started,
            exited,
            exit,
            stop: () => stopProcessGroup(child),
          };
        },
      };
    },
    async remove() {},
  };
}

const TALK = `const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line === "bye") {
    process.stdout.write("bye\\n");
    rl.close();
    return;
  }
  process.stdout.write("echo:" + line + "\\n");
});
rl.on("close", () => process.exit(0));
`;

interface LineReader {
  next(): Promise<string>;
}

function linesFrom(stream: NodeJS.ReadableStream): LineReader {
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString();
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else lines.push(line);
    }
  });
  return {
    next: () =>
      new Promise<string>((resolve) => {
        const line = lines.shift();
        if (line !== undefined) resolve(line);
        else waiters.push(resolve);
      }),
  };
}

function collect(stream: NodeJS.ReadableStream): { text: () => string } {
  let text = "";
  stream.on("data", (chunk: Buffer | string) => {
    text += typeof chunk === "string" ? chunk : chunk.toString();
  });
  return { text: () => text };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Contract = Pick<WorktreeProvider, "id" | "remove"> & {
  open(run: WorktreeRun & { repo: string }): Promise<Sandbox>;
  /** Where a process sees itself, when that is not the folder of the run */
  cwd?: string;
  /** Whether a process of a run is still there, when it is not one of the host */
  alive?(id: string, pid: number): Promise<boolean>;
  skip?: string | false;
};

/** The test box as the contract tests open a sandbox: the run's files are in the folder they name */
function boxContract(): Contract {
  const boxRepo = makeRepo({ "README.md": "# app\n" });
  const folders = new Map<string, string>();
  const box = createTestBox({ work: (id) => folders.get(id)! });
  return {
    id: box.id,
    open({ id, worktree }) {
      folders.set(id, worktree);
      git(boxRepo, "branch", `run/${id}`);
      return box.open({ id, repo: boxRepo, branch: `run/${id}`, base: "main", prepareHome: () => {}, limits: DEFAULT_LIMITS });
    },
    remove: box.remove,
  };
}

/** The real box: its node is in PATH, and its processes are asked for inside it */
function openshellContract(): Contract {
  const boxRepo = makeRepo({ "README.md": "# app\n" });
  const boxId = (id: string) => `t${TOKEN}-${id}`;
  return {
    id: openshellProvider.id,
    cwd: "/sandbox/work",
    skip: SKIP_WITHOUT_BOX,
    async open({ id }) {
      git(boxRepo, "branch", `run/${boxId(id)}`);
      const sandbox = await openshellProvider.open({ id: boxId(id), repo: boxRepo, branch: `run/${boxId(id)}`, base: "main", prepareHome: () => {}, limits: { memory: 512 * 1024 ** 2, cpus: 1 } });
      return { ...sandbox, cwd: sandbox.cwd, spawn: (command, args, options) => sandbox.spawn(command === process.execPath ? "node" : command, args, options) };
    },
    remove: ({ id }) => openshellProvider.remove({ id: boxId(id) }),
    alive: async (id, pid) => (await execIn(`af-${boxId(id)}`, ["kill", "-0", String(pid)])).code === 0,
  };
}

const TOKEN = randomBytes(3).toString("hex");

const providers: Contract[] = [noneProvider, createBareProvider(), boxContract(), openshellContract()];

const T = { skip: process.platform === "win32" ? "the sandbox contract tests need a POSIX system" : false, timeout: 30_000 };

const repo = tempDir("agent-fab-sandbox-repo-");
git(repo, "init", "-q");

before(buildImage);

for (const provider of providers) {
  describe(`${provider.id} sandbox contract`, { skip: provider.skip ?? false, concurrency: provider.skip === undefined ? 1 : 3 }, () => {
    it("keeps standard input open for a long conversation over standard output", T, async (t) => {
      t.after(() => provider.remove({ id: "talk" }));
      const dir = tempDir(`agent-fab-sandbox-talk-${provider.id}-`);
      const sandbox = await provider.open({ id: "talk", worktree: dir, repo });
      assert.equal(sandbox.cwd, provider.cwd ?? dir);
      const proc = sandbox.spawn(process.execPath, ["-e", TALK]);
      const stdin = proc.stdin;
      assert.ok(stdin, "agents get a standard input pipe by default");
      const lines = linesFrom(proc.stdout);
      for (let i = 0; i < 25; i++) {
        stdin.write(`message-${i}\n`);
        assert.equal(await lines.next(), `echo:message-${i}`);
      }
      stdin.write("bye\n");
      assert.equal(await lines.next(), "bye");
      const result = await proc.exit;
      assert.equal(result.code, 0);
      assert.equal(result.signal, null);
      await provider.remove({ id: "talk" });
    });

    it("gives a process /dev/null as standard input when asked for none", T, async (t) => {
      t.after(() => provider.remove({ id: "stdin" }));
      const dir = tempDir(`agent-fab-sandbox-stdin-${provider.id}-`);
      const sandbox = await provider.open({ id: "stdin", worktree: dir, repo });
      const script = `
        const fs = require("node:fs");
        const tty = require("node:tty");
        const s = fs.fstatSync(0);
        process.stdout.write(JSON.stringify({ fifo: s.isFIFO(), socket: s.isSocket(), char: s.isCharacterDevice(), tty: tty.isatty(0) }));
      `;
      const proc = sandbox.spawn(process.execPath, ["-e", script], { stdin: "none" });
      assert.equal(proc.stdin, null);
      const out = collect(proc.stdout);
      assert.equal((await proc.exit).code, 0);
      assert.deepEqual(JSON.parse(out.text()), { fifo: false, socket: false, char: true, tty: false });
    });

    it("delivers large output without losing it", T, async (t) => {
      t.after(() => provider.remove({ id: "large" }));
      const dir = tempDir(`agent-fab-sandbox-large-${provider.id}-`);
      const sandbox = await provider.open({ id: "large", worktree: dir, repo });
      const size = 2 * 1024 * 1024;
      const script = `
        const big = "x".repeat(${size});
        process.stdout.write(big, () => process.stderr.write("err".repeat(100), () => process.exit(0)));
      `;
      const proc = sandbox.spawn(process.execPath, ["-e", script]);
      const out = collect(proc.stdout);
      const err = collect(proc.stderr);
      const result = await proc.exit;
      assert.equal(result.code, 0);
      assert.equal(out.text().length, size);
      assert.equal(out.text()[0], "x");
      assert.equal(out.text().at(-1), "x");
      assert.equal(err.text(), "err".repeat(100));
    });

    it("reports exit codes", T, async (t) => {
      t.after(() => provider.remove({ id: "exit" }));
      const dir = tempDir(`agent-fab-sandbox-exit-${provider.id}-`);
      const sandbox = await provider.open({ id: "exit", worktree: dir, repo });
      const failed = sandbox.spawn(process.execPath, ["-e", "process.exit(7)"]);
      const failure = await failed.exit;
      assert.equal(failure.code, 7);
      assert.equal(failure.signal, null);
      const ok = sandbox.spawn(process.execPath, ["-e", "process.exit(0)"]);
      assert.equal((await ok.exit).code, 0);
    });

    it("starts in the sandbox's working directory", T, async (t) => {
      t.after(() => provider.remove({ id: "cwd" }));
      const dir = tempDir(`agent-fab-sandbox-cwd-${provider.id}-`);
      const sandbox = await provider.open({ id: "cwd", worktree: dir, repo });
      assert.equal(sandbox.cwd, provider.cwd ?? dir);
      const proc = sandbox.spawn(process.execPath, ["-e", "process.stdout.write(process.cwd())"]);
      const out = collect(proc.stdout);
      assert.equal((await proc.exit).code, 0);
      assert.equal(out.text(), provider.cwd ?? dir);
    });

    it("sets the environment passed to spawn", T, async (t) => {
      t.after(() => provider.remove({ id: "env" }));
      const dir = tempDir(`agent-fab-sandbox-env-${provider.id}-`);
      const sandbox = await provider.open({ id: "env", worktree: dir, repo });
      const hostKey = "AGENT_FAB_SANDBOX_CONTRACT_ENV";
      const previous = process.env[hostKey];
      process.env[hostKey] = "host";
      try {
        const script = `process.stdout.write(String(process.env.${hostKey} ?? "") + "|" + String(process.env.SANDBOX_EXPLICIT ?? ""))`;
        const proc = sandbox.spawn(process.execPath, ["-e", script], { env: { [hostKey]: "given", SANDBOX_EXPLICIT: "yes" } });
        const out = collect(proc.stdout);
        assert.equal((await proc.exit).code, 0);
        assert.equal(out.text(), "given|yes");
      } finally {
        if (previous === undefined) delete process.env[hostKey];
        else process.env[hostKey] = previous;
      }
    });

    it("stops the process and the children it started", T, async (t) => {
      t.after(() => provider.remove({ id: "stop" }));
      const dir = tempDir(`agent-fab-sandbox-stop-${provider.id}-`);
      const sandbox = await provider.open({ id: "stop", worktree: dir, repo });
      const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        process.stdout.write(String(child.pid) + "\\n");
        setInterval(() => {}, 1000);
      `;
      const proc = sandbox.spawn(process.execPath, ["-e", script]);
      const lines = linesFrom(proc.stdout);
      const pid = Number(await lines.next());
      assert.ok(pid > 0);
      const isAlive = async () => (provider.alive ? provider.alive("stop", pid) : alive(pid));
      assert.equal(await isAlive(), true, "the child process is running");
      await proc.stop();
      assert.equal(await pollUntil(async () => !(await isAlive()), 3_000, 10), true, "the child process of the stopped sandbox process is gone");
      assert.notEqual((await proc.exit).code, 0);
    });

    it("runs two sandboxes side by side without interfering", T, async (t) => {
      t.after(async () => {
        await provider.remove({ id: "a" });
        await provider.remove({ id: "b" });
      });
      const dirA = tempDir(`agent-fab-sandbox-a-${provider.id}-`);
      const dirB = tempDir(`agent-fab-sandbox-b-${provider.id}-`);
      const a = await provider.open({ id: "a", worktree: dirA, repo });
      const b = await provider.open({ id: "b", worktree: dirB, repo });
      const script = `
        const readline = require("node:readline");
        process.stdout.write("cwd:" + process.cwd() + "\\n");
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => process.stdout.write("echo:" + line + "\\n"));
        rl.on("close", () => process.exit(0));
      `;
      const pa = a.spawn(process.execPath, ["-e", script]);
      const pb = b.spawn(process.execPath, ["-e", script]);
      assert.ok(pa.stdin && pb.stdin);
      const la = linesFrom(pa.stdout);
      const lb = linesFrom(pb.stdout);
      assert.equal(await la.next(), `cwd:${provider.cwd ?? dirA}`);
      assert.equal(await lb.next(), `cwd:${provider.cwd ?? dirB}`);
      pa.stdin.write("one\n");
      pb.stdin.write("two\n");
      assert.equal(await la.next(), "echo:one");
      assert.equal(await lb.next(), "echo:two");

      await pa.stop();
      await pa.exit;
      pb.stdin.write("still here\n");
      assert.equal(await lb.next(), "echo:still here");
      pb.stdin.end();
      assert.equal((await pb.exit).code, 0);
    });
  });
}

describe("the test provider", () => {
  it("passes on no environment variables of the host", T, async () => {
    const dir = tempDir("agent-fab-sandbox-bare-env-");
    const bare = createBareProvider();
    const sandbox: Sandbox = await bare.open({ id: "bare-env", worktree: dir });
    const key = "AGENT_FAB_SANDBOX_HOST_ONLY";
    const previous = process.env[key];
    process.env[key] = "secret";
    try {
      const proc = sandbox.spawn(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? ""))`]);
      const out = collect(proc.stdout);
      assert.equal((await proc.exit).code, 0);
      assert.equal(out.text(), "");
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
});
