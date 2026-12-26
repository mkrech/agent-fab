// The private home and named variables of a sandboxed run: .board/config.json validation, private
// directories (surviving a restart, removed with the run), the environment of agents and commands,
// agent settings copies/links, short TMPDIR, and the bundled scripts' mktemp in TMPDIR.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager, BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { type BoardConfig, readBoardConfig, resolveSandboxReadPath, sandboxReadProblem, writeBoardConfig } from "../src/board/config.ts";
import type { AgentBackend, LlmResult, LlmSessionOptions } from "../src/engine/types.ts";
import { AcpSession, createOpencodeBackend } from "../src/exec/acp.ts";
import { opencodeAuthSource, opencodeConfigSource, opencodeSandboxRead, piAgentDir, piAgentSource, piSandboxRead, piSessionsDir, prepareOpencodeHome, preparePiHome } from "../src/exec/agent-sandbox.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import { stopProcessGroup } from "../src/exec/process-group.ts";
import {
  type Sandbox,
  type SandboxExit,
  type SandboxProcess,
  type SandboxProvider,
  type SandboxRun,
  type SandboxSpawnOptions,
  ensurePrivateRunDirs,
  privateRunDirs,
  removePrivateRunDirs,
  sandboxEnvironment,
} from "../src/exec/sandbox.ts";
import { runShell } from "../src/exec/local.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP, shortTmp } from "./short-tmp.ts";

const roots: string[] = [];
const managers: RunManager[] = [];
after(async () => {
  const privateRuns = managers.flatMap((m) => m.list().map((run) => ({ repo: m.repo, id: run.id })));
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateRuns) removePrivateRunDirs(repo, id);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const ENV_WORKFLOW = `digraph Env {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  agent [prompt="hi"]
  cmd [script="env > cmd-env.txt"]
  start -> agent -> cmd -> exit
}`;

function makeRepo(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-home-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  const all: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/mini.dot": WORKFLOW,
    ".board/workflows/env.dot": ENV_WORKFLOW,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

function makeRepoWithConfig(config: BoardConfig): string {
  return makeRepo({ ".board/config.json": `${JSON.stringify(config)}\n` });
}

function manager(options: ConstructorParameters<typeof RunManager>[0]): RunManager {
  const m = new RunManager(options);
  managers.push(m);
  return m;
}

function workflowPath(repo: string, name = "mini"): string {
  return join(repo, ".board", "workflows", `${name}.dot`);
}

/** Wrap a child process as a SandboxProcess (like the none provider) */
function wrapChild(child: ChildProcess): SandboxProcess {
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
}

interface TestSandboxProvider extends SandboxProvider {
  opened: SandboxRun[];
  removed: string[];
}

/** A provider for the tests that behaves like a sandbox for the environment and private home */
function createSandboxProvider(id = "testbox"): TestSandboxProvider {
  const opened: SandboxRun[] = [];
  const removed: string[] = [];
  return {
    id,
    opened,
    removed,
    async unavailable() {
      return undefined;
    },
    async open(run): Promise<Sandbox> {
      opened.push(run);
      if (!run.home || !run.tmpdir) throw new Error("the test sandbox needs a private home and TMPDIR");
      const home = run.home;
      const tmp = run.tmpdir;
      return {
        cwd: run.worktree,
        home,
        tmpdir: tmp,
        spawn(command, args, options: SandboxSpawnOptions = {}) {
          const env = sandboxEnvironment({ home, tmpdir: tmp, names: run.sandboxEnv ?? [], env: options.env, host: process.env });
          const child = spawn(command, args, {
            cwd: run.worktree,
            env,
            stdio: [options.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
            detached: true,
          });
          return wrapChild(child);
        },
      };
    },
    async remove(run) {
      removed.push(run.id);
    },
  };
}

function fakeBackend(prompt: () => Promise<LlmResult> = async () => ({ text: "done", aborted: false })): AgentBackend {
  return {
    id: "fake",
    async openSession() {
      return {
        async prompt() {
          return prompt();
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

function hangingBackend(): AgentBackend {
  let release: () => void = () => {};
  return {
    id: "fake",
    async openSession() {
      return {
        prompt: () =>
          new Promise<LlmResult>((resolve) => {
            release = () => resolve({ text: "", aborted: true });
          }),
        async steer() {},
        async followUp() {},
        async abort() {
          release();
        },
        async close() {},
      };
    },
  };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function withEnv(over: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(over)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Every path below root with its type and content, without following symlinks */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string, rel: string): void => {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
    else if (st.isDirectory()) {
      out[rel || "."] = "dir";
      for (const entry of readdirSync(path).sort()) walk(join(path, entry), rel ? `${rel}/${entry}` : entry);
    } else out[rel] = `file:${readFileSync(path, "utf8")}`;
  };
  walk(root, "");
  return out;
}

/** Replace a path (also a directory) by a link to target */
function linkTo(linkPath: string, target: string): void {
  rmSync(linkPath, { recursive: true, force: true });
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, "dir");
}

describe(".board/config.json sandboxEnv and sandboxRead", () => {
  it("reads names and paths, trims them, and writes them back", () => {
    const repo = makeRepo({
      ".board/config.json": JSON.stringify({ sandboxEnv: [" OPENAI_API_KEY ", "HOME_TEST_FOR_SANDBOX"], sandboxRead: [" ~/.config/opencode "], sandbox: "none" }),
    });
    assert.deepEqual(readBoardConfig(repo), {
      sandbox: "none",
      sandboxEnv: ["OPENAI_API_KEY", "HOME_TEST_FOR_SANDBOX"],
      sandboxRead: ["~/.config/opencode"],
    });
    const written = makeRepo();
    writeBoardConfig(written, { agent: "pi", sandboxEnv: ["A"], sandboxRead: ["~/.config/opencode"] });
    assert.deepEqual(readBoardConfig(written), { agent: "pi", sandboxEnv: ["A"], sandboxRead: ["~/.config/opencode"] });
    assert.deepEqual(readBoardConfig(makeRepo({ ".board/config.json": '{"sandboxEnv": [], "sandboxRead": []}\n' })), { sandboxEnv: [], sandboxRead: [] });
  });

  it("reads sandboxFilters names, trims them, writes them, and refuses anything but names", () => {
    const repo = makeRepo({ ".board/config.json": JSON.stringify({ sandboxFilters: [" upper ", "diff.external"] }) });
    assert.deepEqual(readBoardConfig(repo), { sandboxFilters: ["upper", "diff.external"] });
    const written = makeRepo();
    writeBoardConfig(written, { sandboxFilters: ["custom"] });
    assert.deepEqual(readBoardConfig(written), { sandboxFilters: ["custom"] });
    for (const config of [
      { sandboxFilters: "upper" },
      { sandboxFilters: [3] },
      { sandboxFilters: [""] },
      { sandboxFilters: [{ name: "x" }] },
    ]) {
      const bad = makeRepoWithConfig(config as never);
      assert.throws(() => readBoardConfig(bad), /sandboxFilters/, JSON.stringify(config));
    }
  });

  it("refuses sandboxEnv entries with a value, and anything but names", () => {
    for (const config of [
      { sandboxEnv: ["OPENAI_API_KEY=sk-secret"] },
      { sandboxEnv: ["sk-secret"] },
      { sandboxEnv: ["A B"] },
      { sandboxEnv: [{ name: "X", value: "y" }] as unknown as string[] },
      { sandboxEnv: [3] as unknown as string[] },
      { sandboxEnv: [""] },
      { sandboxEnv: "OPENAI_API_KEY" as unknown as string[] },
      { sandboxRead: [3] as unknown as string[] },
      { sandboxRead: [""] },
      { sandboxRead: "~/.config/opencode" as unknown as string[] },
    ]) {
      const repo = makeRepoWithConfig(config);
      assert.throws(() => readBoardConfig(repo), /sandbox(Env|Read)/, JSON.stringify(config));
    }
    const repo = makeRepo({ ".board/config.json": '{"sandboxEnv": ["OPENAI_API_KEY=sk-secret"]}\n' });
    assert.throws(() => readBoardConfig(repo), (err: Error) => /sandboxEnv/.test(err.message) && /names only/.test(err.message) && !err.message.includes("sk-secret"));
  });

  it("refuses paths that would open the whole home, ~/.ssh, or the login of gh or glab", () => {
    const home = homedir();
    const bad = [
      "~",
      "~/",
      "/",
      home,
      dirname(home),
      "~/.ssh",
      "~/.ssh/id_rsa",
      "~/.config",
      "~/.config/gh",
      "~/.config/gh/hosts.yml",
      "~/.config/glab-cli",
      "~/.config/glab-cli/config.yml",
      "~/Library/Application Support/glab-cli",
      "~/Library/Application Support/glab-cli/config.yml",
    ];
    for (const path of bad) {
      const repo = makeRepoWithConfig({ sandboxRead: [path] });
      assert.throws(() => readBoardConfig(repo), (err: Error) => /sandboxRead/.test(err.message), path);
    }
    assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxRead: ["~"] })), /whole home/);
    assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxRead: ["~/.ssh"] })), /~\/\.ssh/);
    assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxRead: ["~/.config/gh/hosts.yml"] })), /login of gh/);
    assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxRead: ["~/.config/glab-cli/config.yml"] })), /login of glab/);
    assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxRead: ["~/Library/Application Support/glab-cli/config.yml"] })), /login of glab/);
    const repo = makeRepoWithConfig({ sandboxRead: ["~/.config/opencode", "~/.pi/agent", "docs/notes"] });
    assert.deepEqual(readBoardConfig(repo).sandboxRead, ["~/.config/opencode", "~/.pi/agent", "docs/notes"]);
    assert.equal(resolveSandboxReadPath("~/.config/opencode", repo), join(home, ".config", "opencode"));
    assert.equal(resolveSandboxReadPath("docs/notes", repo), join(repo, "docs/notes"));
  });

  it("refuses the main checkout as a whole, a folder that contains it and its .board folder, but allows a single file or folder in it", () => {
    const repo = makeRepo();
    const bad: [string, RegExp][] = [
      [".", /main checkout/],
      ["..", /main checkout/],
      [repo, /main checkout/],
      [dirname(repo), /main checkout/],
      [join(repo, ".board"), /\.board/],
      [join(repo, ".board", "config.json"), /\.board/],
      [join(repo, ".board", "runs", "run.json"), /\.board/],
    ];
    for (const [path, what] of bad) {
      assert.throws(
        () => {
          writeBoardConfig(repo, { sandboxRead: [path] });
          readBoardConfig(repo);
        },
        (err: Error) => /sandboxRead/.test(err.message) && what.test(err.message),
        path,
      );
    }
    for (const path of ["README.md", "docs/notes", join(repo, "README.md"), join(repo, ".git")]) {
      assert.equal(sandboxReadProblem(path, repo), undefined, path);
    }
  });

  it("refuses the same paths written in another case, such as ~/.SSH", () => {
    const repo = makeRepo();
    const home = homedir();
    const upper = (p: string) => p.replace(/[a-z]/g, (char) => char.toUpperCase());
    const bad = [
      upper(home),
      `~/.SSH`,
      `~/.Ssh/Id_Rsa`,
      `~/.CONFIG/GH`,
      `~/.CONFIG/gh/Hosts.yml`,
      `~/.CONFIG/GLAB-CLI`,
      `~/.CONFIG/GLAB-CLI/Config.yml`,
      upper(join(repo, ".board")),
      join(repo, ".BOARD", "config.json"),
      upper(repo),
      upper(dirname(repo)),
    ];
    for (const path of bad) assert.match(sandboxReadProblem(path, repo) ?? "", /sandboxRead/, path);
    assert.equal(sandboxReadProblem(join(repo, "Docs", "Notes"), repo), undefined, "a folder in the main checkout stays allowed");
  });

  it("refuses the logins of gh and glab under XDG_CONFIG_HOME", async () => {
    const xdg = join(homedir(), "agent-fab-xdg-config");
    await withEnv({ XDG_CONFIG_HOME: xdg }, async () => {
      const checks: [string, RegExp][] = [
        [join(xdg, "gh"), /login of gh/],
        [join(xdg, "gh", "hosts.yml"), /login of gh/],
        [join(xdg, "glab-cli"), /login of glab/],
        [join(xdg, "glab-cli", "config.yml"), /login of glab/],
      ];
      for (const [path, what] of checks) {
        const repo = makeRepoWithConfig({ sandboxRead: [path] });
        assert.throws(() => readBoardConfig(repo), (err: Error) => what.test(err.message), path);
      }
    });
  });
});

describe("short TMPDIR and bundled scripts", () => {
  it("test/short-tmp.ts uses the temporary folder when it is short enough", () => {
    assert.equal(shortTmp("/tmp/af-12345678-abcdef", "darwin"), "/tmp/af-12345678-abcdef");
    assert.equal(shortTmp("/private/var/folders/3r/y3xj_xkn53l9dnltlb50lrfh0000gn/T", "darwin"), "/tmp");
    assert.equal(shortTmp("/run/user/1000", "linux"), "/run/user/1000");
    assert.ok(Buffer.byteLength(join(SHORT_TMP, "agent-fab-test-XXXXXX", "app-0123456789.sock")) <= 103, SHORT_TMP);
  });

  it("the bundled scripts create their temporary files in TMPDIR", () => {
    const scripts = [
      "scripts/ticket/resolve.sh",
      "scripts/forge/pr-create.sh",
      "scripts/ticket/check-audit.sh",
      "scripts/ticket/check-research.sh",
    ];
    for (const file of scripts) {
      const text = readFileSync(join(BUNDLED_WORKFLOWS, file), "utf8");
      assert.doesNotMatch(text, /mktemp(?: -d)?\)/, `${file} still calls mktemp without a template`);
      assert.match(text, /mktemp(?: -d)? "\$\{TMPDIR:-\/tmp\}\/agent-fab\.XXXXXX"/, `${file} uses TMPDIR`);
    }
  });

  it("resolve.sh works with TMPDIR set", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-resolve-")));
    roots.push(root);
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const ticket = join(root, "ticket.md");
    writeFileSync(ticket, "# Ticket\n\n**Status:** ready-for-agent\n\n- [ ] x\n");
    const script = readFileSync(join(BUNDLED_WORKFLOWS, "scripts/ticket/resolve.sh"), "utf8").replace("{{ inputs.ticket }}", ticket);
    const result = await runShell({ cwd: root, script, language: "shell", env: { TMPDIR: tmp }, signal: new AbortController().signal, onOutput: () => {} });
    assert.equal(result.exitCode, 0, result.output);
    assert.match(readFileSync(ticket, "utf8"), /\*\*Status:\*\* resolved/);
  });
});

describe("private home, TMPDIR and named variables", () => {
  it("sets HOME, TMPDIR, fixed and named variables, and leaves other host variables out", () => {
    const home = "/tmp/private-home";
    const tmp = "/tmp/af-test";
    const env = sandboxEnvironment({
      home,
      tmpdir: tmp,
      names: ["PASSED_ON", "NOT_SET_A"],
      env: { AGENT_FAB_RUN_ID: "r1", AGENT_FAB: "1" },
      host: {
        PATH: "/usr/bin",
        LANG: "de_DE.UTF-8",
        TERM: "xterm",
        TZ: "UTC",
        PASSED_ON: "a-secret-value",
        NOT_SET_OTHER: "missing",
        HOME: "/Users/someone",
        TMPDIR: "/var/folders/long",
        XDG_CONFIG_HOME: "/Users/someone/.config",
      },
    });
    assert.equal(env.HOME, home);
    assert.equal(env.TMPDIR, tmp);
    assert.equal(env.XDG_CONFIG_HOME, join(home, ".config"));
    assert.equal(env.XDG_DATA_HOME, join(home, ".local/share"));
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.LANG, "de_DE.UTF-8");
    assert.equal(env.TERM, "xterm");
    assert.equal(env.TZ, "UTC");
    assert.equal(env.PASSED_ON, "a-secret-value");
    assert.equal(env.NOT_SET_A, undefined);
    assert.equal(env.NOT_SET_OTHER, undefined);
    assert.equal(env.AGENT_FAB_RUN_ID, "r1");
    assert.equal(env.AGENT_FAB, "1");
  });

  it("passes the named and agent-fab variables to a sandboxed agent and command stage, not a made-up host key", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const hostRoot = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-sandbox-host-")));
    roots.push(hostRoot);
    const fakeHome = join(hostRoot, "home");
    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(fakeHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "m1" }));
    const fakePi = join(hostRoot, "fake-pi.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("agent-env.json", JSON.stringify(process.env));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const data = cmd.type === "get_last_assistant_text" ? { text: "done" } : {};
  process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, success: true, data }) + "\\n");
  if (cmd.type === "prompt") process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
});
`,
      { mode: 0o755 },
    );
    const repo = makeRepoWithConfig({ sandboxEnv: ["PASSED_ON", "AGENT_FAB_TEST_MISSING"] });
    const provider = createSandboxProvider();
    const secret = "super-secret-value-for-sandbox-test";
    await withEnv({ HOME: fakeHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined, PASSED_ON: secret, MADE_UP_HOST_KEY: "must-not-leak" }, async () => {
      const m = manager({
        repo,
        backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })],
        sandboxProvider: provider,
      });
      const state = await m.createRun(workflowPath(repo, "env"), "Env", { task: "Env" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      const agentEnv = JSON.parse(readFileSync(join(state.worktree, "agent-env.json"), "utf8")) as Record<string, string>;
      const commandEnv = Object.fromEntries(
        readFileSync(join(state.worktree, "cmd-env.txt"), "utf8")
          .split("\n")
          .filter((l) => l.includes("="))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      );
      for (const env of [agentEnv, commandEnv]) {
        assert.equal(env.MADE_UP_HOST_KEY, undefined, "a made-up host key stays outside the sandbox");
        assert.equal(env.PASSED_ON, secret, "a named variable is passed on");
        assert.equal(env.AGENT_FAB_RUN_ID, state.id);
        assert.equal(env.AGENT_FAB, "1");
        assert.equal(env.HOME, provider.opened[0]!.home);
        assert.equal(env.TMPDIR, provider.opened[0]!.tmpdir);
        assert.ok(env.PATH);
      }
      assert.equal(agentEnv.PI_CODING_AGENT_DIR, piAgentDir(provider.opened[0]!.home!));
      assert.equal(agentEnv.MADE_UP_HOST_KEY, undefined);
      // the missing sandboxEnv name is reported once in the run's log, without any value
      const logs = readFileSync(join(repo, ".board", "runs", `${state.id}.log.jsonl`), "utf8");
      const runFile = readFileSync(join(repo, ".board", "runs", `${state.id}.json`), "utf8");
      assert.equal(logs.match(/AGENT_FAB_TEST_MISSING/g)?.length, 1, "reported once");
      assert.match(logs, /not set on the host/);
      assert.ok(!logs.includes(secret), "passed-on value not in the log");
      assert.ok(!runFile.includes(secret), "passed-on value not in the run file");
      assert.ok(!logs.includes("must-not-leak"));
      assert.ok(!runFile.includes("must-not-leak"));
      await m.discard(state.id);
    });
  });

  it("creates a private home and a short TMPDIR, keeps them over a restart, and removes them on discard and merge", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const repo = makeRepo();
    const provider = createSandboxProvider();
    const connection = createServer();
    // first run: hanging, cancelled, then resumed by a new manager after a restart
    const first = manager({ repo, backends: [hangingBackend()], sandboxProvider: provider });
    const state = await first.createRun(workflowPath(repo), "Life", { task: "Life" });
    await waitFor(() => provider.opened.length === 1);
    const run = provider.opened[0]!;
    assert.equal(run.home, join(repo, ".board", "sandboxes", state.id, "home"));
    assert.equal(run.home, privateRunDirs(repo, state.id).home);
    assert.ok(existsSync(run.home!));
    assert.ok(existsSync(run.tmpdir!));
    assert.ok(Buffer.byteLength(join(run.tmpdir!, "app-0123456789.sock")) <= 103, run.tmpdir!);
    // a Unix socket in TMPDIR really fits (103 bytes on macOS)
    await new Promise<void>((resolveListen, reject) => {
      connection.once("error", reject);
      connection.listen(join(run.tmpdir!, "s.sock"), () => resolveListen());
    });
    await new Promise<void>((resolveClose) => connection.close(() => resolveClose()));
    writeFileSync(join(run.home!, "marker"), "kept\n");
    await first.cancel(state.id);
    await waitFor(() => state.status === "cancelled");
    first.flush();
    await first.shutdown();

    const second = manager({ repo, backends: [fakeBackend()], sandboxProvider: provider });
    second.loadPersisted();
    const persisted = second.get(state.id)!;
    assert.ok(existsSync(join(run.home!, "marker")), "private home survives a daemon restart");
    await second.resume(state.id);
    await waitFor(() => persisted.state.status === "succeeded" || persisted.state.status === "failed");
    assert.equal(persisted.state.status, "succeeded", persisted.state.error);
    assert.equal(provider.opened[1]!.home, run.home);
    assert.equal(provider.opened[1]!.tmpdir, run.tmpdir);
    assert.equal(readFileSync(join(run.home!, "marker"), "utf8"), "kept\n");
    await second.discard(state.id);
    assert.equal(existsSync(run.home!), false, "discard removes the private home");
    assert.equal(existsSync(run.tmpdir!), false, "discard removes the private TMPDIR");

    // merge removes them as well
    const writingBackend: AgentBackend = {
      id: "fake",
      async openSession(options) {
        return {
          async prompt() {
            writeFileSync(join(options.cwd, "README.md"), "# merged\n");
            return { text: "done", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
    };
    const third = manager({ repo, backends: [writingBackend], sandboxProvider: provider });
    const merged = await third.createRun(workflowPath(repo), "Merged", { task: "Merged" });
    await waitFor(() => merged.status === "succeeded" || merged.status === "failed");
    assert.equal(merged.status, "succeeded", merged.error);
    const mergedRun = provider.opened.find((r) => r.id === merged.id)!;
    assert.ok(existsSync(mergedRun.home!));
    await third.merge(merged.id);
    assert.equal(existsSync(mergedRun.home!), false, "merge removes the private home");
    assert.equal(existsSync(mergedRun.tmpdir!), false, "merge removes the private TMPDIR");
  });
});

function fakePersonHome(): string {
  const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-person-home-")));
  roots.push(root);
  mkdirSync(join(root, ".pi", "agent", "extensions"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent", "npm"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent", "sessions"), { recursive: true });
  writeFileSync(join(root, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model-pi" }));
  writeFileSync(join(root, ".pi", "agent", "auth.json"), JSON.stringify({ token: "pi-login" }));
  writeFileSync(join(root, ".pi", "agent", "extensions", "ext.ts"), "export default {};\n");
  writeFileSync(join(root, ".pi", "agent", "sessions", "old.jsonl"), "{}\n");
  mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
  writeFileSync(join(root, ".config", "opencode", "opencode.jsonc"), JSON.stringify({ model: "provider/model-oc", provider: { test: {} } }));
  writeFileSync(join(root, ".config", "opencode", "plugins", "plugin.js"), "export default {};\n");
  mkdirSync(join(root, ".local", "share", "opencode"), { recursive: true });
  writeFileSync(join(root, ".local", "share", "opencode", "auth.json"), JSON.stringify({ github: { oauth: "login" } }));
  return root;
}

describe("agent settings in a sandbox", () => {
  it("copies pi settings and login, links pi subfolders, and names what to read", () => {
    const hostHome = fakePersonHome();
    const privateHome = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-private-home-")));
    roots.push(privateHome);
    const ctx = { home: privateHome, hostHome, hostEnv: { HOME: hostHome } };
    preparePiHome(ctx);
    const dest = piAgentDir(privateHome);
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "settings.json"), "utf8")), { defaultProvider: "test", defaultModel: "model-pi" });
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "auth.json"), "utf8")), { token: "pi-login" });
    assert.equal(readlinkSync(join(dest, "extensions")), realpathSync(join(hostHome, ".pi", "agent", "extensions")));
    assert.equal(readlinkSync(join(dest, "npm")), realpathSync(join(hostHome, ".pi", "agent", "npm")));
    assert.equal(existsSync(join(dest, "sessions")), false, "sessions of the person are left out");
    assert.ok(piSandboxRead(ctx).includes(realpathSync(join(hostHome, ".pi", "agent", "extensions"))));
    assert.equal(piAgentSource(ctx), join(hostHome, ".pi", "agent"));
    assert.equal(piSessionsDir(privateHome), join(privateHome, "sessions"));
    // preparing again after a restart keeps sessions in the private home
    mkdirSync(piSessionsDir(privateHome), { recursive: true });
    writeFileSync(join(piSessionsDir(privateHome), "run.jsonl"), "{}\n");
    preparePiHome(ctx);
    assert.equal(readFileSync(join(piSessionsDir(privateHome), "run.jsonl"), "utf8"), "{}\n");
  });

  it("gives opencode a writable settings copy with linked subfolders and login, even when the person's folder is read-only", async () => {
    const hostHome = fakePersonHome();
    const hostConfig = join(hostHome, ".config", "opencode");
    chmodSync(hostConfig, 0o555);
    const privateHome = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-private-oc-")));
    roots.push(privateHome);
    try {
      const ctx = { home: privateHome, hostHome, hostEnv: { HOME: hostHome } };
      prepareOpencodeHome(ctx);
      const dest = join(privateHome, ".config", "opencode");
      assert.deepEqual(JSON.parse(readFileSync(join(dest, "opencode.jsonc"), "utf8")), { model: "provider/model-oc", provider: { test: {} } });
      assert.equal(readlinkSync(join(dest, "plugins")), realpathSync(join(hostConfig, "plugins")));
      assert.equal(readlinkSync(join(privateHome, ".local", "share", "opencode", "auth.json")), realpathSync(join(hostHome, ".local", "share", "opencode", "auth.json")));
      const read = opencodeSandboxRead(ctx);
      assert.ok(read.includes(realpathSync(hostConfig)));
      assert.ok(read.includes(realpathSync(join(hostHome, ".local", "share", "opencode", "auth.json"))));
      assert.equal(opencodeConfigSource(ctx), join(hostHome, ".config", "opencode"));
      assert.equal(opencodeAuthSource(ctx), join(hostHome, ".local", "share", "opencode", "auth.json"));
      const before = readdirSync(hostConfig).sort();
      // opencode writes its own folder; the person's stays as it is
      writeFileSync(join(dest, ".gitignore"), "node_modules\n");
      writeFileSync(join(dest, "package.json"), "{}\n");
      assert.deepEqual(readdirSync(hostConfig).sort(), before);
      assert.equal(existsSync(join(hostConfig, ".gitignore")), false);
    } finally {
      chmodSync(hostConfig, 0o755);
    }
    assert.ok(hostConfig);
  });

  it("opencode starts with the person's settings in the sandbox and changes nothing in the person's folder", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const hostHome = fakePersonHome();
    const hostConfig = join(hostHome, ".config", "opencode");
    chmodSync(hostConfig, 0o555);
    const fakeOpencode = join(hostHome, "fake-opencode.mjs");
    writeFileSync(
      fakeOpencode,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const dir = join(process.env.XDG_CONFIG_HOME, "opencode");
const config = readFileSync(join(dir, "opencode.jsonc"), "utf8");
writeFileSync(join(dir, ".gitignore"), "node_modules\\n");
writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "run" }));
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const ok = (result) => send({ id: msg.id, result });
  if (msg.method === "initialize") return ok({ protocolVersion: 1, agentCapabilities: {} });
  if (msg.method === "session/new") return ok({ sessionId: "ses_1", configOptions: [] });
  if (msg.method === "session/set_config_option") return ok({ configOptions: [] });
  if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "ses_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: config } } } });
    return ok({ stopReason: "end_turn" });
  }
  if (msg.method === "session/delete") return ok({});
});
`,
      { mode: 0o755 },
    );
    const repo = makeRepo();
    const provider = createSandboxProvider();
    try {
      await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
        const m = manager({ repo, backends: [createOpencodeBackend(fakeOpencode)], sandboxProvider: provider });
        const state = await m.createRun(workflowPath(repo), "OC", { task: "OC" });
        await waitFor(() => state.status === "succeeded" || state.status === "failed");
        assert.equal(state.status, "succeeded", state.error);
        const home = provider.opened[0]!.home!;
        assert.equal(readFileSync(join(home, ".config", "opencode", ".gitignore"), "utf8"), "node_modules\n");
        assert.equal(existsSync(join(hostConfig, ".gitignore")), false, "the person's settings folder is unchanged");
        assert.equal(existsSync(join(hostConfig, "package.json")), false);
        await m.discard(state.id);
      });
    } finally {
      chmodSync(hostConfig, 0o755);
    }
  });

  it("keeps pi sessions in the private home and resumes them after a restart", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const hostHome = fakePersonHome();
    const fakePi = join(hostHome, "fake-pi-session.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session.jsonl");
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
writeFileSync(join(process.cwd(), "pi-call-" + process.pid + ".json"), JSON.stringify({ args, env: process.env }));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const data = cmd.type === "get_state" ? { sessionFile } : cmd.type === "get_last_assistant_text" ? { text: "done" } : {};
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") send({ type: "agent_settled", aborted: false });
});
`,
      { mode: 0o755 },
    );
    const repo = makeRepo({
      ".board/workflows/thread.dot": `digraph Thread { graph [goal="{{ inputs.task }}"] start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="Build {{ goal }}", fidelity=full]
        start -> implement -> exit }`,
    });
    const provider = createSandboxProvider();
    try {
      await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
        const first = manager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandboxProvider: provider });
        const state = await first.createRun(workflowPath(repo, "thread"), "Thread", { task: "Thread" });
        await waitFor(() => state.status === "succeeded" || state.status === "failed");
        assert.equal(state.status, "succeeded", state.error);
        const home = provider.opened[0]!.home!;
        const token = state.threads?.__run__?.resume;
        assert.ok(token, "pi reported its session file");
        assert.ok(token.startsWith(piSessionsDir(home)), `session lives in the private home: ${token}`);
        assert.ok(existsSync(token), "session file exists");
        first.flush();
        await first.shutdown();

        const second = manager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandboxProvider: provider });
        second.loadPersisted();
        await second.return(state.id, "again");
        const persisted = second.get(state.id)!;
        await waitFor(() => persisted.state.status === "succeeded" || persisted.state.status === "failed");
        assert.equal(persisted.state.status, "succeeded", persisted.state.error);
        const calls = readdirSync(persisted.state.worktree)
          .filter((f) => f.startsWith("pi-call-"))
          .map((f) => JSON.parse(readFileSync(join(persisted.state.worktree, f), "utf8")) as { args: string[]; env: Record<string, string> });
        assert.ok(calls.length >= 2, "two pi processes ran");
        const secondCall = calls.find((call) => call.args.includes("--session"));
        assert.ok(secondCall, "the resumed pi got --session");
        const sessionAt = secondCall.args.indexOf("--session");
        assert.equal(secondCall.args[sessionAt + 1], token);
        assert.equal(secondCall.env.PI_CODING_AGENT_DIR, piAgentDir(home));
        assert.equal(secondCall.args[secondCall.args.indexOf("--session-dir") + 1], piSessionsDir(home));
        await second.discard(state.id);
      });
    } finally {
      rmSync(dirname(fakePi), { recursive: true, force: true });
    }
  });

  it("keeps opencode sessions in the private home and resumes them after a restart", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const fakeAgent = join(realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-fake-oc-session-"))), "fake-acp.mjs");
    roots.push(dirname(fakeAgent));
    writeFileSync(
      fakeAgent,
      `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const stateFile = join(process.env.XDG_DATA_HOME, "opencode", "sessions.json");
const readSessions = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : []);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const ok = (result) => send({ id: msg.id, result });
  const p = msg.params ?? {};
  if (msg.method === "initialize") return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, delete: {} } } });
  if (msg.method === "session/new") {
    const id = "ses_restart";
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify([id]));
    return ok({ sessionId: id, configOptions: [] });
  }
  if (msg.method === "session/resume") {
    if (!readSessions().includes(p.sessionId)) return send({ id: msg.id, error: { code: -32002, message: "Session not found" } });
    return ok({ configOptions: [] });
  }
  if (msg.method === "session/set_config_option") return ok({ configOptions: [] });
  if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed" } } } });
    return ok({ stopReason: "end_turn" });
  }
  if (msg.method === "session/delete") return ok({});
});
`,
      { mode: 0o755 },
    );
    const hostHome = fakePersonHome();
    const repo = makeRepo();
    const runDirs = ensurePrivateRunDirs(repo, "oc-session");
    try {
      await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
        prepareOpencodeHome({ home: runDirs.home });
        const agent = { id: "opencode", command: fakeAgent, args: [] };
        const base: LlmSessionOptions = {
          runId: "oc-session",
          nodeId: "n1",
          kind: "agent",
          cwd: repo,
          sessionName: "test",
          onLog: () => {},
          onStats: () => {},
          onUiRequest: async () => ({ cancelled: true }),
        };
        const sandboxFor = (): Sandbox => ({
          cwd: repo,
          home: runDirs.home,
          tmpdir: runDirs.tmpdir,
          spawn(command, args, options: SandboxSpawnOptions = {}) {
            const env = sandboxEnvironment({ home: runDirs.home, tmpdir: runDirs.tmpdir, names: [], env: options.env, host: process.env });
            const child = spawn(command, args, {
              cwd: repo,
              env,
              stdio: [options.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
              detached: true,
            });
            return wrapChild(child);
          },
        });
        const first = await AcpSession.open(agent, base, sandboxFor());
        const answer = await first.prompt("hello");
        assert.equal(answer.text, "resumed");
        const token = first.resume;
        assert.equal(token, "ses_restart");
        await first.close();
        assert.ok(existsSync(join(runDirs.home, ".local", "share", "opencode", "sessions.json")), "session stored in the private home");

        // after a restart: same private home, a new process resumes the session
        const second = await AcpSession.open(agent, { ...base, resume: token }, sandboxFor());
        assert.equal(second.resumed, true);
        await second.close();
      });
    } finally {
      rmSync(join(repo, ".board", "sandboxes", "oc-session"), { recursive: true, force: true });
      rmSync(runDirs.tmpdir, { recursive: true, force: true });
    }
  });
});

describe("links the run left in its private home", () => {
  function sentinelOutside(root: string): void {
    mkdirSync(join(root, "opencode", "plugins"), { recursive: true });
    writeFileSync(join(root, "opencode", "opencode.jsonc"), "outside-opencode\n");
    writeFileSync(join(root, "opencode", "package.json"), "outside-package\n");
    writeFileSync(join(root, "opencode", "plugins", "keep"), "outside-plugin\n");
    mkdirSync(join(root, "share", "opencode"), { recursive: true });
    writeFileSync(join(root, "share", "opencode", "auth.json"), "outside-auth\n");
    mkdirSync(join(root, "pi-agent", "extensions"), { recursive: true });
    writeFileSync(join(root, "pi-agent", "settings.json"), "outside-settings\n");
    writeFileSync(join(root, "pi-agent", "extensions", "keep"), "outside-ext\n");
    mkdirSync(join(root, "sessions"), { recursive: true });
    writeFileSync(join(root, "sessions", "keep"), "outside-session\n");
  }

  it("prepares settings, links and sessions without writing or deleting through them, and refuses a linked tmp directory", { skip: SKIP_IN_SANDBOX }, () => {
    const hostHome = fakePersonHome();
    const repo = makeRepo();
    const dirs = ensurePrivateRunDirs(repo, "tamper");
    const outside = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-outside-")));
    roots.push(outside);
    sentinelOutside(outside);
    const before = snapshot(outside);
    const ctx = { home: dirs.home, hostHome, hostEnv: { HOME: hostHome } };
    const hostOpenCode = readFileSync(join(hostHome, ".config", "opencode", "opencode.jsonc"), "utf8");
    const hostPi = readFileSync(join(hostHome, ".pi", "agent", "settings.json"), "utf8");

    // .config is a link to the outside folder
    linkTo(join(dirs.home, ".config"), outside);
    ensurePrivateRunDirs(repo, "tamper");
    prepareOpencodeHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(dirs.home, ".config")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(dirs.home, ".config")).isDirectory(), true);
    assert.equal(readFileSync(join(dirs.home, ".config", "opencode", "opencode.jsonc"), "utf8"), hostOpenCode);

    // .config/opencode is a link to the outside plugins/settings folder
    linkTo(join(dirs.home, ".config", "opencode"), join(outside, "opencode"));
    prepareOpencodeHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(dirs.home, ".config", "opencode")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(dirs.home, ".config", "opencode")).isDirectory(), true);
    assert.equal(readFileSync(join(dirs.home, ".config", "opencode", "opencode.jsonc"), "utf8"), hostOpenCode);
    assert.equal(readlinkSync(join(dirs.home, ".config", "opencode", "plugins")), realpathSync(join(hostHome, ".config", "opencode", "plugins")));

    // .local is a link to the outside folder
    linkTo(join(dirs.home, ".local"), outside);
    prepareOpencodeHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(dirs.home, ".local")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(dirs.home, ".local")).isDirectory(), true);
    assert.equal(
      readlinkSync(join(dirs.home, ".local", "share", "opencode", "auth.json")),
      realpathSync(join(hostHome, ".local", "share", "opencode", "auth.json")),
    );

    // pi-agent is a link to the outside folder
    linkTo(join(dirs.home, "pi-agent"), join(outside, "pi-agent"));
    preparePiHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(dirs.home, "pi-agent")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(dirs.home, "pi-agent")).isDirectory(), true);
    assert.equal(readFileSync(join(dirs.home, "pi-agent", "settings.json"), "utf8"), hostPi);
    assert.equal(readlinkSync(join(dirs.home, "pi-agent", "extensions")), realpathSync(join(hostHome, ".pi", "agent", "extensions")));

    // sessions is a link to the outside folder
    linkTo(join(dirs.home, "sessions"), join(outside, "sessions"));
    ensurePrivateRunDirs(repo, "tamper");
    preparePiHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(dirs.home, "sessions")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(dirs.home, "sessions")).isDirectory(), true);

    // a temporary directory that is a link is refused
    const tmpRun = privateRunDirs(repo, "tamper-tmp");
    mkdirSync(join(tmpRun.tmpdir, ".."), { recursive: true });
    linkTo(tmpRun.tmpdir, outside);
    assert.throws(() => ensurePrivateRunDirs(repo, "tamper-tmp"), /not a real directory/);
    assert.deepEqual(snapshot(outside), before);
    rmSync(tmpRun.tmpdir, { force: true });
    removePrivateRunDirs(repo, "tamper");
    removePrivateRunDirs(repo, "tamper-tmp");
  });

  it("after a restart and a new session keeps the outside folder unchanged and gives the agent its settings", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const hostHome = fakePersonHome();
    const fakePi = join(hostHome, "fake-pi-tamper.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dir = process.env.PI_CODING_AGENT_DIR;
const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
const sessionDir = arg("--session-dir");
const sessionFile = arg("--session") ?? join(sessionDir, "session.jsonl");
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
writeFileSync(join(process.cwd(), "pi-seen-" + process.pid + ".json"), JSON.stringify({ settings, agentDir: dir, sessionDir, sessionFile }));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const data = cmd.type === "get_state" ? { sessionFile } : cmd.type === "get_last_assistant_text" ? { text: "done" } : {};
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") send({ type: "agent_settled", aborted: false });
});
`,
      { mode: 0o755 },
    );
    const repo = makeRepo({
      ".board/workflows/thread.dot": `digraph Thread { graph [goal="{{ inputs.task }}"] start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="Build {{ goal }}", fidelity=full]
        start -> implement -> exit }`,
    });
    const provider = createSandboxProvider();
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const first = manager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi }), createOpencodeBackend()], sandboxProvider: provider });
      const state = await first.createRun(workflowPath(repo, "thread"), "Tamper", { task: "Tamper" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      const home = provider.opened[0]!.home!;
      first.flush();
      await first.shutdown();

      // the run replaces its settings and session directories by links to a folder outside
      const outside = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-tamper-outside-")));
      roots.push(outside);
      sentinelOutside(outside);
      const before = snapshot(outside);
      linkTo(join(home, ".config"), outside);
      linkTo(join(home, ".local"), outside);
      linkTo(join(home, "pi-agent"), join(outside, "pi-agent"));
      linkTo(join(home, "sessions"), join(outside, "sessions"));
      const hostOpenCode = readFileSync(join(hostHome, ".config", "opencode", "opencode.jsonc"), "utf8");

      const second = manager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi }), createOpencodeBackend()], sandboxProvider: provider });
      second.loadPersisted();
      await second.return(state.id, "again");
      const persisted = second.get(state.id)!;
      await waitFor(() => persisted.state.status === "succeeded" || persisted.state.status === "failed");
      assert.equal(persisted.state.status, "succeeded", persisted.state.error);
      assert.deepEqual(snapshot(outside), before, "the host wrote nothing through the run's links");
      assert.equal(lstatSync(join(home, ".config")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(home, ".local")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(home, "pi-agent")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(home, "sessions")).isSymbolicLink(), false);
      assert.equal(readFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "utf8"), hostOpenCode);
      assert.equal(
        readlinkSync(join(home, ".local", "share", "opencode", "auth.json")),
        realpathSync(join(hostHome, ".local", "share", "opencode", "auth.json")),
      );
      const seen = readdirSync(persisted.state.worktree)
        .filter((f) => f.startsWith("pi-seen-"))
        .map((f) => JSON.parse(readFileSync(join(persisted.state.worktree, f), "utf8")) as { settings: { defaultModel: string }; agentDir: string; sessionDir: string; sessionFile: string });
      const last = seen.at(-1);
      assert.ok(last, "the new session ran");
      assert.equal(last.settings.defaultModel, "model-pi");
      assert.equal(last.agentDir, piAgentDir(home));
      assert.equal(last.sessionDir, piSessionsDir(home));
      assert.ok(last.sessionFile.startsWith(piSessionsDir(home)), "the new session is in the private home");
      await second.discard(state.id);
    });
  });
});
