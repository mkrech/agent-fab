// Shared setup for the srt tests: temporary roots, the run fixture, git, srt readiness, process
// helpers, settings observation and cleanup. Each test file runs in its own process, so HOME and
// PATH changes stay within one file; the tests of one file still run one after another.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ManagerOptions, RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmResult } from "../src/engine/types.ts";
import { sandboxGitPaths } from "../src/exec/git.ts";
import { ensurePrivateRunDirs, privateRunDirs, removePrivateRunDirs, type Sandbox, type SandboxRun } from "../src/exec/sandbox.ts";
import { srtProvider } from "../src/exec/srt.ts";
import { IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP } from "./short-tmp.ts";

export const roots: string[] = [];
export const privateDirs: { repo: string; id: string }[] = [];
export const managers: RunManager[] = [];

/** Shortened grace period for tests: long enough to see SIGTERM first and wait for SIGKILL, short enough to be fast */
export const TEST_KILL_GRACE_MS = 500;

/** Path of the timestamp a SIGTERM-ignoring test process writes when SIGTERM arrives */
export function termFileOf(pidFile: string): string {
  return `${pidFile}.term`;
}

/** Checks that a stop took at least the test grace period (SIGKILL only after the grace period) */
export function assertKillWaitedForGrace(startedAt: number, what: string): void {
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= TEST_KILL_GRACE_MS, `${what} sent SIGKILL only after the grace period of ${TEST_KILL_GRACE_MS} ms (took ${elapsed} ms)`);
}

/** Checks that SIGKILL came a grace period after the SIGTERM timestamp written by a stubborn process */
export function assertKillWaitedAfterSigtermAt(termAt: number, what: string): void {
  assert.ok(Number.isFinite(termAt), `${what}: the SIGTERM handler recorded a time`);
  const waited = Date.now() - termAt;
  assert.ok(waited >= TEST_KILL_GRACE_MS - 150, `${what} sent SIGKILL only after the grace period (${waited} ms after SIGTERM)`);
}

/** Checks that SIGKILL came a grace period after the SIGTERM timestamp in a file written by a stubborn process */
export function assertKillWaitedAfterSigterm(termFile: string, what: string): void {
  assertKillWaitedAfterSigtermAt(Number(readFileSync(termFile, "utf8")), what);
}

/** A RunManager for srt tests: pushes it for cleanup and shortens the kill grace period */
export function createManager(options: ManagerOptions): RunManager {
  const m = new RunManager({ killGraceMs: TEST_KILL_GRACE_MS, ...options });
  managers.push(m);
  return m;
}

/** Open (or find again) an srt sandbox with the shortened test kill grace period */
export function openSrt(run: SandboxRun): Promise<Sandbox> {
  return srtProvider.open({ ...run, killGraceMs: TEST_KILL_GRACE_MS });
}

export async function cleanupSrtTests(): Promise<void> {
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateDirs) {
    try {
      removePrivateRunDirs(repo, id);
    } catch {
      // tests may have broken the directory on purpose
    }
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}

export const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
export const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: "utf8" }).trim();
export const SRT_LINUX_TESTS = process.env.AGENT_FAB_TEST_SRT_LINUX === "1";
export const LINUX_TEST_SKIP = SRT_LINUX_TESTS ? false : "set AGENT_FAB_TEST_SRT_LINUX=1 to run the Linux tests";

export function tempDir(prefix: string, base = SHORT_TMP): string {
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  roots.push(dir);
  return dir;
}

export async function srtReady(t: { skip: (reason?: string) => void }): Promise<boolean> {
  if (IN_SANDBOX) {
    t.skip("inside a sandbox: cannot start srt inside a sandbox");
    return false;
  }
  if (process.platform === "linux" && !SRT_LINUX_TESTS) {
    t.skip("srt is not supported on Linux yet; set AGENT_FAB_TEST_SRT_LINUX=1 to run the Linux tests");
    return false;
  }
  const why = await srtProvider.unavailable();
  if (!why) return true;
  t.skip(`srt is not available: ${why}`);
  return false;
}

export interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
}

export function collect(stream: NodeJS.ReadableStream): { text: () => string } {
  let text = "";
  stream.on("data", (chunk: Buffer | string) => {
    text += typeof chunk === "string" ? chunk : chunk.toString();
  });
  return { text: () => text };
}

export function runIn(sandbox: Sandbox, command: string, args: string[], env: Record<string, string> = {}): Promise<CommandResult> {
  const proc = sandbox.spawn(command, args, { stdin: "none", env });
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);
  return proc.exit.then(({ code, signal }) => ({ code, signal, out: out.text(), err: err.text() }));
}

export function sh(sandbox: Sandbox, script: string, env: Record<string, string> = {}): Promise<CommandResult> {
  return runIn(sandbox, "/bin/sh", ["-c", script], env);
}

export async function withEnv(over: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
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

export async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SrtSettingsFile {
  network: {
    allowedDomains: string[];
    deniedDomains: string[];
    allowLocalPorts?: number[];
    allowLocalBinding?: boolean;
  };
  filesystem: {
    denyRead: string[];
    allowRead: string[];
    allowWrite: string[];
    denyWrite: string[];
  };
}

export function settingsDirOf(home: string): string {
  return join(dirname(home), "srt-settings");
}

export function readSettingsDir(dir: string): SrtSettingsFile[] {
  if (!existsSync(dir)) return [];
  const out: SrtSettingsFile[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as SrtSettingsFile);
    } catch {
      // a process may remove its own file while we read the folder
    }
  }
  return out;
}

/** The per-process settings files while one process of the sandbox is alive; each process has its own and removes it when it ends */
export async function liveSettings(sandbox: Sandbox, home: string): Promise<SrtSettingsFile[]> {
  const dir = settingsDirOf(home);
  const proc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none" });
  try {
    await waitFor(() => readSettingsDir(dir).length > 0, 10_000);
    return readSettingsDir(dir);
  } finally {
    await proc.stop().catch(() => {});
    await proc.exit.catch(() => {});
  }
}

/** Settings files seen while a run opens and closes its short-lived per-process files */
export async function settingsDuring<T>(root: string, run: () => Promise<T>): Promise<{ result: T; files: SrtSettingsFile[] }> {
  const seen = new Map<string, SrtSettingsFile>();
  const scan = (dir: string, depth = 0): void => {
    if (depth > 4 || !existsSync(dir)) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      if (entry.name === "srt-settings") {
        let names: string[] = [];
        try {
          names = readdirSync(full);
        } catch {
          continue;
        }
        for (const name of names) {
          if (seen.has(name) || !name.endsWith(".json")) continue;
          try {
            seen.set(name, JSON.parse(readFileSync(join(full, name), "utf8")) as SrtSettingsFile);
          } catch {
            // the process removed its own file while we read it
          }
        }
      } else if (entry.name !== "home" && entry.name !== "tmp") {
        scan(full, depth + 1);
      }
    }
  };
  const timer = setInterval(() => scan(root), 5);
  try {
    const result = await run();
    scan(root);
    return { result, files: [...seen.values()] };
  } finally {
    clearInterval(timer);
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A root process that spawns a detached intermediate process, which spawns a detached SIGTERM-
 * ignoring grandchild and exits. The grandchild is reparented away from the process tree.
 */
function doubleForkScript(pidFile: string, intermediatePidFile: string, exit: boolean, onSigterm: string): string {
  const grandchild = `const fs = require("node:fs"); process.on("SIGTERM", () => { ${onSigterm} }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const intermediate = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore", detached: true }).unref(); fs.writeFileSync(${JSON.stringify(intermediatePidFile)}, String(process.pid)); setTimeout(() => process.exit(0), 50);`;
  const finish = exit
    ? `const fs = require("node:fs"); const wait = () => { if (fs.existsSync(${JSON.stringify(intermediatePidFile)})) process.exit(0); setTimeout(wait, 10); }; wait();`
    : "setInterval(() => {}, 1000);";
  return `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], { stdio: "ignore", detached: true }).unref(); ${finish}`;
}

export function doubleForkRootScript(pidFile: string, intermediatePidFile: string, exit = false): string {
  return doubleForkScript(pidFile, intermediatePidFile, exit, `fs.writeFileSync(${JSON.stringify(termFileOf(pidFile))}, String(Date.now()));`);
}

/** Like doubleForkRootScript, but the grandchild records SIGTERM in its private HOME so the marker survives worktree removal */
export function doubleForkHomeTermRootScript(pidFile: string, intermediatePidFile: string, exit = false): string {
  return doubleForkScript(pidFile, intermediatePidFile, exit, `fs.writeFileSync(require("node:path").join(process.env.HOME, "descendant.term"), String(Date.now()));`);
}

export async function waitForDoubleFork(pidFile: string, intermediatePidFile: string, timeout = 10_000): Promise<{ grandchildPid: number; intermediatePid: number }> {
  await waitFor(() => existsSync(pidFile) && existsSync(intermediatePidFile), timeout);
  const intermediatePid = Number(readFileSync(intermediatePidFile, "utf8"));
  await waitFor(() => !processAlive(intermediatePid), timeout);
  return { grandchildPid: Number(readFileSync(pidFile, "utf8")), intermediatePid };
}

export function fakeBackend(prompt: (options: { cwd: string; nodeId: string }) => Promise<LlmResult> | LlmResult): AgentBackend {
  return {
    id: "fake",
    async openSession(options) {
      return {
        async prompt() {
          return await prompt({ cwd: options.cwd, nodeId: options.nodeId });
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

export const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

export interface RunFixture {
  root: string;
  repo: string;
  worktree: string;
  otherTree: string;
  id: string;
  home: string;
  tmpdir: string;
  otherHome: string;
  otherTmpdir: string;
  gitPaths: ReturnType<typeof sandboxGitPaths>;
  /** A path named by sandboxRead; under the closed person home when one is given */
  allowedRead: string;
}

export function makeRunFixture(homeRoot?: string): RunFixture {
  const root = tempDir("agent-fab-srt-run-");
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Person");
  git(repo, "config", "user.email", "person@example.invalid");
  writeFileSync(join(repo, "README.md"), "# main checkout\n");
  writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(repo, "branch", "other");
  const id = "abc";
  const worktree = join(root, `app-run-${id}`);
  git(repo, "worktree", "add", "-q", "-b", `run/${id}`, worktree);
  const otherTree = join(root, "app-run-other");
  git(repo, "worktree", "add", "-q", "-b", "run/other", otherTree);
  writeFileSync(join(otherTree, "other-secret.txt"), "other run secret\n");
  const dirs = ensurePrivateRunDirs(repo, id);
  privateDirs.push({ repo, id });
  const other = ensurePrivateRunDirs(repo, "other");
  privateDirs.push({ repo, id: "other" });
  writeFileSync(join(other.home, "secret.txt"), "other private home secret\n");
  writeFileSync(join(other.tmpdir, "secret.txt"), "other private tmpdir secret\n");
  const gitPaths = sandboxGitPaths(repo, worktree);
  const worktreeGitDir = gitPaths.write[3]!;
  writeFileSync(join(worktreeGitDir, "config.worktree"), "");
  // A readable path named by sandboxRead; inside the closed home when there is one, so the
  // positive test proves allowRead overrides denyRead.
  const allowedRead = homeRoot ? join(homeRoot, ".config", "allowed-tool") : join(root, "allowed-read");
  mkdirSync(allowedRead, { recursive: true });
  writeFileSync(join(allowedRead, "data.txt"), "allowed data\n");
  return {
    root,
    repo,
    worktree,
    otherTree,
    id,
    home: dirs.home,
    tmpdir: dirs.tmpdir,
    otherHome: other.home,
    otherTmpdir: other.tmpdir,
    gitPaths,
    allowedRead,
  };
}

export async function openFixture(fixture: RunFixture, options: { sandboxRead?: string[]; sandboxEnv?: string[] } = {}): Promise<Sandbox> {
  return openSrt({
    id: fixture.id,
    worktree: fixture.worktree,
    repo: fixture.repo,
    home: fixture.home,
    tmpdir: fixture.tmpdir,
    sandboxRead: options.sandboxRead ?? [fixture.allowedRead],
    sandboxEnv: options.sandboxEnv ?? [],
    git: fixture.gitPaths,
  });
}

/**
 * Shared setup for the cases of "a run that spawned a reparented grandchild and exited ends it on
 * shutdown, and after return/update/resume ends it on cancel, shutdown, merge or discard". Each
 * case lives in its own test file, so the cases run side by side.
 */
export function restartFixture() {
  const root = tempDir("agent-fab-srt-restart-");
  const personHome = join(root, "person-home");
  mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
  const restartWorkflow = `digraph Restart {
  graph [goal="{{ inputs.task }}", return_to="work"]
  start [shape=Mdiamond] exit [shape=Msquare]
  spawn [script="node spawn.js"]
  work [prompt="work"]
  start -> work -> spawn -> exit
}`;
  const updateWorkflow = `digraph U { start [shape=Mdiamond] exit [shape=Msquare]
  ask [prompt="Update"]
  start -> ask -> exit }`;
  const fakePi = join(root, "fake-pi-restart.mjs");
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session.jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: "done" };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") {
    if (existsSync("hold")) {
      writeFileSync("hold-prompt-started", "1");
      return;
    }
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
  }
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const makeRepo = (name: string): string => {
    const repo = join(root, name);
    mkdirSync(join(repo, ".board", "workflows", "lib"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "restart.dot"), restartWorkflow);
    writeFileSync(join(repo, ".board", "workflows", "lib", "update.dot"), updateWorkflow);
    writeFileSync(join(repo, "spawn.js"), `${doubleForkHomeTermRootScript("descendant.pid", "intermediate.pid", true)}\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    return repo;
  };
  const startRun = async (name: string) => {
    const repo = makeRepo(name);
    const m = createManager({ repo, piCommand: fakePi, sandbox: "srt" });
    const info = m.listWorkflows().find((w) => w.name === "Restart")!;
    const state = await m.createRun(info.path, "Spawn", { task: "Spawn" });
    await waitFor(() => state.status !== "running", 30_000);
    assert.equal(state.status, "succeeded", state.error);
    const { grandchildPid, intermediatePid } = await waitForDoubleFork(join(state.worktree, "descendant.pid"), join(state.worktree, "intermediate.pid"), 20_000);
    assert.equal(processAlive(intermediatePid), false, "the intermediate parent exited");
    const termFile = join(privateRunDirs(state.repo, state.id).home, "descendant.term");
    return { repo, m, state, grandchildPid, termFile };
  };
  return { root, personHome, startRun };
}
