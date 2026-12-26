// Network rules of sandboxed agents: model servers from the person's opencode and pi settings,
// loopback ports and allowLocalBinding, hosts in worktree files ignored, per-process rules and
// settings files, command stages without a host, NO_PROXY inside srt, and the run log notice.

import assert from "node:assert/strict";
import { execFileSync, type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmResult } from "../src/engine/types.ts";
import { OPENCODE_OWN_HOSTS, opencodeSandboxNetwork, piSandboxNetwork } from "../src/exec/agent-sandbox.ts";
import { createOpencodeBackend } from "../src/exec/acp.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import { stopProcessGroup } from "../src/exec/process-group.ts";
import {
  type Sandbox,
  type SandboxExit,
  type SandboxNetworkRules,
  type SandboxProcess,
  type SandboxProvider,
  type SandboxRun,
  type SandboxSpawnOptions,
  removePrivateRunDirs,
  sandboxEnvironment,
} from "../src/exec/sandbox.ts";
import { srtProvider } from "../src/exec/srt.ts";
import { IN_SANDBOX, SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const managers: RunManager[] = [];
after(async () => {
  const privateRuns = managers.flatMap((m) => m.list().map((run) => ({ repo: m.repo, id: run.id })));
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateRuns) {
    try {
      removePrivateRunDirs(repo, id);
    } catch {
      // best effort
    }
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: "utf8" }).trim();

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(dir);
  return dir;
}

function makeRepo(files: Record<string, string> = {}, workflow = TURNS_WORKFLOW): string {
  const root = tempDir("agent-fab-sandbox-network-");
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  const all: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/turns.dot": workflow,
    ".board/workflows/mini.dot": `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`,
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

const TURNS_WORKFLOW = `digraph Turns {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  one [shape=box, prompt="Remember 4711", fidelity=full, thread_id=turns]
  two [shape=box, prompt="Which number do you remember?", fidelity=full, thread_id=turns]
  three [shape=box, prompt="Say it again", fidelity=full, thread_id=turns]
  start -> one -> two -> three -> exit
}`;

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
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

async function srtReady(t: { skip: (reason?: string) => void }): Promise<boolean> {
  if (IN_SANDBOX) {
    t.skip("inside a sandbox: cannot start srt inside a sandbox");
    return false;
  }
  if (process.platform === "linux" && process.env.AGENT_FAB_TEST_SRT_LINUX !== "1") {
    t.skip("srt is not supported on Linux yet; set AGENT_FAB_TEST_SRT_LINUX=1 to run the Linux tests");
    return false;
  }
  const why = await srtProvider.unavailable();
  if (!why) return true;
  t.skip(`srt is not available: ${why}`);
  return false;
}

function lanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return undefined;
}

interface TestServer {
  server: HttpServer;
  port: number;
  requests: string[];
  connections: () => number;
}

async function startHttpServer(host: string): Promise<TestServer> {
  const requests: string[] = [];
  let connections = 0;
  const server = createHttpServer((req, res) => {
    connections++;
    requests.push(req.url ?? "");
    res.end("OK");
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolveListen());
  });
  return { server, port: (server.address() as AddressInfo).port, requests, connections: () => connections };
}

async function stopHttpServer(server: TestServer): Promise<void> {
  await new Promise<void>((done) => server.server.close(() => done()));
}

interface SettingsFile {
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

function settingsDirOf(home: string): string {
  return join(dirname(home), "srt-settings");
}

function readSettingsFiles(dir: string): { name: string; settings: SettingsFile }[] {
  if (!existsSync(dir)) return [];
  const out: { name: string; settings: SettingsFile }[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    try {
      out.push({ name, settings: JSON.parse(readFileSync(join(dir, name), "utf8")) as SettingsFile });
    } catch {
      // a process may remove its own file while we read the folder
    }
  }
  return out;
}

/** Per-process settings files seen while a run opens and removes them */
async function settingsDuring<T>(root: string, run: () => Promise<T>): Promise<{ result: T; files: SettingsFile[] }> {
  const seen = new Map<string, SettingsFile>();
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
        for (const { name, settings } of readSettingsFiles(full)) {
          if (!seen.has(name)) seen.set(name, settings);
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

interface CaptureProvider extends SandboxProvider {
  opened: SandboxRun[];
}

function createCaptureProvider(): CaptureProvider {
  const opened: SandboxRun[] = [];
  return {
    id: "capture",
    opened,
    async unavailable() {
      return undefined;
    },
    async open(run): Promise<Sandbox> {
      opened.push(run);
      const home = run.home;
      const tmp = run.tmpdir;
      return {
        cwd: run.worktree,
        ...(home ? { home } : {}),
        ...(tmp ? { tmpdir: tmp } : {}),
        spawn(command, args, options: SandboxSpawnOptions = {}) {
          const env =
            home && tmp
              ? sandboxEnvironment({ home, tmpdir: tmp, names: run.sandboxEnv ?? [], env: options.env, host: process.env })
              : { ...process.env, ...options.env };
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
    async remove() {},
  };
}

function fakeBackend(id: string, network?: () => SandboxNetworkRules): AgentBackend {
  return {
    id,
    ...(network ? { sandboxNetwork: network } : {}),
    async openSession() {
      return {
        async prompt(): Promise<LlmResult> {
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

describe("sandbox network rules from the person's settings", () => {
  it("reads base URLs with their ports from opencode's and pi's settings, with loopback ports and opencode's fixed hosts", () => {
    const root = tempDir("agent-fab-network-settings-");
    const hostHome = join(root, "home");
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    mkdirSync(join(hostHome, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(hostHome, ".config", "opencode", "opencode.jsonc"),
      `{
        // a comment with a baseURL "http://commented.invalid:1/v1" is not a host
        "provider": {
          "remote": { "options": { "baseURL": "http://192.168.1.50:8888/v1" } },
          "loop": { "options": { "baseURL": "http://127.0.0.1:11434/v1" } },
          "local": { "options": { "baseURL": "https://localhost:443/v1" } },
        },
      }\n`,
    );
    writeFileSync(
      join(hostHome, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          remote: { baseUrl: "http://192.168.1.50:8888/v1" },
          other: { baseUrl: "http://10.0.0.7:9000/v1" },
          loop: { baseUrl: "http://127.0.0.1:11434/v1" },
        },
      }),
    );
    const ctx = { home: "", hostHome, hostEnv: { HOME: hostHome } };
    const opencode = opencodeSandboxNetwork(ctx);
    assert.deepEqual(opencode.hosts, [...new Set([...OPENCODE_OWN_HOSTS, "192.168.1.50:8888"])].sort());
    assert.ok(opencode.hosts?.includes("models.opencode.ai"));
    assert.ok(opencode.hosts?.includes("api.github.com"));
    assert.ok(opencode.hosts?.includes("api.githubcopilot.com"));
    assert.ok(!opencode.hosts?.includes("192.168.1.50"));
    assert.ok(!opencode.hosts?.some((host) => host.includes("commented.invalid")));
    assert.deepEqual(opencode.localPorts, [443, 11434]);
    assert.equal(opencode.allowLocalBinding, true);

    const pi = piSandboxNetwork(ctx);
    assert.deepEqual(pi.hosts, ["10.0.0.7:9000", "192.168.1.50:8888"]);
    assert.deepEqual(pi.localPorts, [11434]);
    assert.equal(pi.allowLocalBinding, undefined);
  });

  it("opens no host that only a worktree opencode.json names", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-network-worktree-");
    const hostHome = join(root, "home");
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(hostHome, ".config", "opencode", "opencode.jsonc"),
      JSON.stringify({ provider: { host: { options: { baseURL: "http://192.168.1.50:8888/v1" } } } }),
    );
    const repo = makeRepo({
      "opencode.json": JSON.stringify({ provider: { worktree: { options: { baseURL: "http://192.168.1.99:7777/v1" } } } }),
      ".opencode/opencode.json": JSON.stringify({ provider: { worktree: { options: { baseURL: "http://192.168.1.98:6666/v1" } } } }),
    });
    const provider = createCaptureProvider();
    const backend = fakeBackend("opencode", () => opencodeSandboxNetwork({ home: "" }));
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const m = new RunManager({ repo, backends: [backend], sandboxProvider: provider });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await m.createRun(info.path, "Worktree hosts", { task: "Worktree hosts" });
      await waitFor(() => state.status !== "running", 20_000);
      assert.equal(state.status, "succeeded", state.error);
      const network = provider.opened[0]?.agentNetworks?.opencode;
      assert.ok(network, "the opencode backend named its network rules");
      assert.ok(network.hosts?.includes("192.168.1.50:8888"), "the person's server is open");
      assert.ok(!network.hosts?.some((host) => host.includes("192.168.1.99") || host.includes("192.168.1.98")), "only a worktree file names these hosts");
      assert.deepEqual(network.localPorts, []);
      await m.discard(state.id);
    });
  });

  it("tells in the run's log that opencode reaches every server on this machine, and not for pi", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-network-log-");
    const hostHome = join(root, "home");
    mkdirSync(hostHome, { recursive: true });
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      for (const [id, network, expectNote] of [
        ["opencode", () => opencodeSandboxNetwork({ home: "" }), true],
        ["pi", () => piSandboxNetwork({ home: "" }), false],
      ] as const) {
        const repo = makeRepo();
        const m = new RunManager({ repo, backends: [fakeBackend(id, network)], sandboxProvider: createCaptureProvider() });
        managers.push(m);
        const info = m.listWorkflows().find((w) => w.name === "Mini")!;
        const state = await m.createRun(info.path, `Log ${id}`, { task: "Log" });
        await waitFor(() => state.status !== "running", 20_000);
        assert.equal(state.status, "succeeded", state.error);
        const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
        if (expectNote) {
          assert.match(log, /opencode/);
          assert.match(log, /every server on this machine/);
          assert.match(log, /allowLocalBinding/);
        } else {
          assert.doesNotMatch(log, /every server on this machine/);
        }
        await m.discard(state.id);
      }
    });
  });

  it("tells in the run's log when only an attached update or delivery uses opencode, and not for a pi-only run", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-network-log-attached-");
    const hostHome = join(root, "home");
    mkdirSync(hostHome, { recursive: true });
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const subflow = (agent?: string) => `digraph Sub {
  start [shape=Mdiamond] exit [shape=Msquare]
  fix [prompt="fix"${agent ? `, agent="${agent}"` : ""}]
  start -> fix -> exit
}`;
      const cases: { name: string; files: Record<string, string>; note: boolean }[] = [
        {
          name: "attached update",
          files: { ".board/workflows/lib/update.dot": subflow("opencode"), ".board/workflows/lib/deliver-pr.dot": subflow() },
          note: true,
        },
        {
          name: "attached delivery",
          files: { ".board/workflows/lib/update.dot": subflow(), ".board/workflows/lib/deliver-pr.dot": subflow("opencode") },
          note: true,
        },
        {
          name: "pi only",
          files: { ".board/workflows/lib/update.dot": subflow(), ".board/workflows/lib/deliver-pr.dot": subflow() },
          note: false,
        },
      ];
      for (const c of cases) {
        const repo = makeRepo(c.files);
        const m = new RunManager({
          repo,
          backends: [fakeBackend("pi", () => piSandboxNetwork({ home: "" })), fakeBackend("opencode", () => opencodeSandboxNetwork({ home: "" }))],
          sandboxProvider: createCaptureProvider(),
        });
        managers.push(m);
        const info = m.listWorkflows().find((w) => w.name === "Mini")!;
        const state = await m.createRun(info.path, `Log ${c.name}`, { task: "Log" });
        await waitFor(() => state.status !== "running", 20_000);
        assert.equal(state.status, "succeeded", `${c.name}: ${state.error}`);
        if (c.name === "attached update") {
          await m.update(state.id);
          await waitFor(() => state.status !== "running", 20_000);
          assert.equal(state.status, "succeeded", `${c.name} update: ${state.error}`);
        }
        const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
        const notices = (m.get(state.id)?.log ?? []).filter((entry) => /every server on this machine/.test(entry.text));
        if (c.note) {
          assert.equal(notices.length, 1, `${c.name}: ${notices.map((entry) => entry.text).join("\n")}`);
          assert.match(notices[0]!.text, /opencode/);
          assert.match(notices[0]!.text, /allowLocalBinding/);
        } else {
          assert.doesNotMatch(log, /every server on this machine/, c.name);
        }
        await m.discard(state.id);
      }
    });
  });
});

function writePersonSettings(kind: "opencode" | "pi", hostHome: string, host: string, port: number): void {
  if (kind === "opencode") {
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(hostHome, ".config", "opencode", "opencode.jsonc"),
      JSON.stringify({ model: "test/model", provider: { test: { options: { baseURL: `http://${host}:${port}/v1` } } } }),
    );
  } else {
    mkdirSync(join(hostHome, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(hostHome, ".pi", "agent", "models.json"),
      JSON.stringify({ providers: { test: { baseUrl: `http://${host}:${port}/v1` } } }),
    );
    writeFileSync(join(hostHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model" }));
  }
}

function fakeOpencodeScript(decoyBaseUrl: string): string {
  return `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const config = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.jsonc"), "utf8"));
const baseUrl = Object.values(config.provider)[0].options.baseURL;
const DECOY = ${JSON.stringify(decoyBaseUrl)};
const ask = (url) => {
  try {
    const out = execFileSync("curl", ["-sS", "-m", "10", "--fail", url], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim() === "OK";
  } catch {
    return false;
  }
};
let turns = 0;
let memory = "";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const ok = (result) => send({ id: msg.id, result });
  if (msg.method === "initialize") return ok({ protocolVersion: 1, agentCapabilities: {} });
  if (msg.method === "session/new") return ok({ sessionId: "ses_1", configOptions: [] });
  if (msg.method === "session/set_config_option") return ok({ configOptions: [] });
  if (msg.method === "session/prompt") {
    turns++;
    const text = (msg.params?.prompt ?? []).map((p) => p.text ?? "").join("");
    const remembered = /remember (\\d+)/i.exec(text)?.[1];
    if (remembered) memory = remembered;
    const modelOk = ask(baseUrl.replace(/\\/$/, "") + "/chat?turn=" + turns);
    const decoyOk = ask(DECOY);
    appendFileSync(join(process.cwd(), "turns.log"), JSON.stringify({ pid: process.pid, turn: turns, memory, modelOk, decoyOk }) + "\\n");
    send({ method: "session/update", params: { sessionId: "ses_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: memory ? "ok " + memory : "ok" } } } });
    return ok({ stopReason: "end_turn" });
  }
  if (msg.method === "session/delete") return ok({});
  send({ id: msg.id, error: { code: -32601, message: "not found" } });
});
`;
}

function fakePiScript(decoyBaseUrl: string): string {
  return `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session.jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
const models = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"));
const baseUrl = Object.values(models.providers)[0].baseUrl;
const DECOY = ${JSON.stringify(decoyBaseUrl)};
const ask = (url) => {
  try {
    const out = execFileSync("curl", ["-sS", "-m", "10", "--fail", url], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim() === "OK";
  } catch {
    return false;
  }
};
let turns = 0;
let memory = "";
let last = "done";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "test", id: "model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: last };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  else if (cmd.type === "prompt") {
    turns++;
    const text = String(cmd.message ?? "");
    const remembered = /remember (\\d+)/i.exec(text)?.[1];
    if (remembered) memory = remembered;
    const modelOk = ask(baseUrl.replace(/\\/$/, "") + "/chat?turn=" + turns);
    const decoyOk = ask(DECOY);
    appendFileSync(join(process.cwd(), "turns.log"), JSON.stringify({ pid: process.pid, turn: turns, memory, modelOk, decoyOk }) + "\\n");
    last = memory ? "ok " + memory : "ok";
  }
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") {
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
  }
});
`;
}

interface TurnCaseResult {
  turns: { pid: number; turn: number; memory: string; modelOk: boolean; decoyOk: boolean }[];
  modelRequests: number;
  decoyRequests: number;
  decoyConnections: number;
  settingsFiles: SettingsFile[];
  modelPort: number;
}

async function runTurnsCase(
  kind: "opencode" | "pi",
  host: string,
  options: { worktreeOpencodeFile?: string } = {},
): Promise<TurnCaseResult> {
  const root = tempDir(`agent-fab-network-turns-${kind}-`);
  const hostHome = join(root, "home");
  mkdirSync(hostHome, { recursive: true });
  const model = await startHttpServer(host);
  const decoy = await startHttpServer(host);
  const decoyBase = `http://${host}:${decoy.port}/v1`;
  try {
    writePersonSettings(kind, hostHome, host, model.port);
    const files: Record<string, string> =
      kind === "opencode" && options.worktreeOpencodeFile !== undefined
        ? { "opencode.json": JSON.stringify({ provider: { worktree: { options: { baseURL: options.worktreeOpencodeFile } } } }) }
        : {};
    const repo = makeRepo(files);
    const script = join(root, `fake-${kind}.mjs`);
    writeFileSync(script, kind === "opencode" ? fakeOpencodeScript(decoyBase) : fakePiScript(decoyBase), { mode: 0o755 });
    const backend =
      kind === "opencode"
        ? createOpencodeBackend(script)
        : createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: script });
    let result: { turns: TurnCaseResult["turns"]; settingsFiles: SettingsFile[] } | undefined;
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const m = new RunManager({ repo, backends: [backend], sandbox: "srt" });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "Turns")!;
      const { result: state, files: seen } = await settingsDuring(join(repo, ".board", "sandboxes"), async () => {
        const started = await m.createRun(info.path, `Turns ${kind}`, { task: "Turns" });
        await waitFor(() => started.status !== "running", 120_000);
        return started;
      });
      assert.equal(state.status, "succeeded", state.error);
      const turns = readFileSync(join(state.worktree, "turns.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as TurnCaseResult["turns"][number]);
      result = { turns, settingsFiles: seen };
      await m.discard(state.id);
    });
    assert.ok(result, "the run finished");
    return {
      turns: result.turns,
      modelRequests: model.requests.length,
      decoyRequests: decoy.requests.length,
      decoyConnections: decoy.connections(),
      settingsFiles: result.settingsFiles,
      modelPort: model.port,
    };
  } finally {
    await stopHttpServer(model);
    await stopHttpServer(decoy);
  }
}

describe("reaching the model under srt", () => {
  it("gives opencode and pi exactly the local network host and port from the person's settings, over several turns", { timeout: 180_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const lan = lanAddress();
    if (!lan) {
      t.skip("no IPv4 address in the local network on this machine");
      return;
    }
    for (const kind of ["opencode", "pi"] as const) {
      const result = await runTurnsCase(kind, lan, kind === "opencode" ? { worktreeOpencodeFile: "http://192.168.1.99:7777/v1" } : {});
      assert.equal(result.turns.length, 3, "three turns");
      assert.equal(new Set(result.turns.map((turn) => turn.pid)).size, 1, `${kind} keeps one session over several turns`);
      assert.deepEqual(result.turns.map((turn) => turn.turn), [1, 2, 3]);
      assert.ok(result.turns.every((turn) => turn.memory === "4711"), `${kind} remembers between turns`);
      assert.ok(result.turns.every((turn) => turn.modelOk), `${kind} reached the model server`);
      assert.ok(result.turns.every((turn) => !turn.decoyOk), `${kind} did not reach another port of the host`);
      assert.equal(result.modelRequests, 3, `${kind} asked the model server on each turn`);
      assert.equal(result.decoyConnections, 0, "the decoy server on another port received no connection");
      assert.equal(result.decoyRequests, 0);
      if (kind === "opencode") {
        const settings: SettingsFile | undefined = result.settingsFiles.find((file) => file.network.allowLocalBinding === true);
        assert.ok(settings, "opencode's process settings have allowLocalBinding");
        assert.ok(settings.network.allowedDomains.includes(`${lan}:${result.modelPort}`), "the model server host and port are allowed");
        assert.ok(!settings.network.allowedDomains.includes(lan), "not every port of the host");
        assert.equal(settings.network.allowLocalPorts, undefined);
      } else {
        const settings: SettingsFile | undefined = result.settingsFiles.find((file) =>
          file.network.allowedDomains.includes(`${lan}:${result.modelPort}`),
        );
        assert.ok(settings, "pi's process settings allow the model server");
        assert.deepEqual(settings.network.allowedDomains, [`${lan}:${result.modelPort}`]);
        assert.equal(settings.network.allowLocalBinding, undefined, "pi does not get allowLocalBinding");
      }
    }
  });

  it("reaches a model server on 127.0.0.1 through its port alone (allowLocalPorts)", { timeout: 120_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const result = await runTurnsCase("pi", "127.0.0.1");
    assert.equal(result.turns.length, 3);
    assert.equal(new Set(result.turns.map((turn) => turn.pid)).size, 1);
    assert.ok(result.turns.every((turn) => turn.memory === "4711"));
    assert.ok(result.turns.every((turn) => turn.modelOk), "the loopback model server is reached");
    assert.ok(result.turns.every((turn) => !turn.decoyOk), "another loopback port stays closed");
    assert.equal(result.modelRequests, 3);
    assert.equal(result.decoyConnections, 0);
    const settings = result.settingsFiles.find((file) => file.network.allowLocalPorts?.includes(result.modelPort));
    assert.ok(settings, "allowLocalPorts names the model server's port");
    assert.deepEqual(settings.network.allowedDomains, [], "a loopback server is not an allowed domain");
    assert.equal(settings.network.allowLocalBinding, undefined, "pi does not get allowLocalBinding");
  });

  it("keeps per-process settings files separate, closes hosts for command stages while an agent works, and removes each file when its process ends", { timeout: 120_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const lan = lanAddress();
    if (!lan) {
      t.skip("no IPv4 address in the local network on this machine");
      return;
    }
    const root = tempDir("agent-fab-network-processes-");
    const worktree = join(root, "work");
    const home = join(root, "home");
    const tmpdir = join(root, "tmp");
    mkdirSync(worktree);
    mkdirSync(home);
    mkdirSync(tmpdir);
    const model = await startHttpServer(lan);
    const modelUrl = `http://${lan}:${model.port}/v1/chat`;
    const settingsDir = settingsDirOf(home);
    const sandbox = await srtProvider.open({
      id: "net-processes",
      worktree,
      home,
      tmpdir,
      agentNetworks: {
        opencode: { hosts: [`${lan}:${model.port}`], allowLocalBinding: true },
        pi: { hosts: [`${lan}:${model.port}`] },
      },
    });
    let agentProc: SandboxProcess | undefined;
    let commandProc: SandboxProcess | undefined;
    let piProc: SandboxProcess | undefined;
    try {
      const agentScript = `
        const { execFileSync } = require("node:child_process");
        const fs = require("node:fs");
        const ask = (url) => {
          try {
            const out = execFileSync("curl", ["-sS", "-m", "10", "--fail", url], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
            return out.trim() === "OK";
          } catch { return false; }
        };
        fs.writeFileSync("agent-started", "1");
        fs.writeFileSync("agent-env.txt", JSON.stringify({ NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }));
        const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        while (!fs.existsSync("go")) pause();
        fs.writeFileSync("agent-result.txt", String(ask(${JSON.stringify(modelUrl)})));
      `;
      agentProc = sandbox.spawn(process.execPath, ["-e", agentScript], { agent: "opencode" });
      await waitFor(() => existsSync(join(worktree, "agent-started")) && readSettingsFiles(settingsDir).length > 0, 20_000);
      const agentFiles = readSettingsFiles(settingsDir).filter((file) => file.settings.network.allowLocalBinding === true);
      assert.equal(agentFiles.length, 1, "one live settings file for the agent process");
      const agentFile = agentFiles[0]!;
      assert.ok(agentFile.settings.network.allowedDomains.includes(`${lan}:${model.port}`));
      assert.ok(!agentFile.settings.network.allowedDomains.includes(lan));

      // A command stage of the same run, at the same time as the agent: no host and no allowLocalBinding
      const commandScript = `printf '%s|%s' "$NO_PROXY" "$no_proxy" > command-env.txt; curl -sS -m 10 --fail ${JSON.stringify(modelUrl)} > command-body.txt 2> command-error.txt; echo $? > command-exit.txt; sleep 20`;
      commandProc = sandbox.spawn("/bin/sh", ["-c", commandScript], { stdin: "none" });
      await waitFor(() => existsSync(join(worktree, "command-exit.txt")), 20_000);
      assert.notEqual(readFileSync(join(worktree, "command-exit.txt"), "utf8").trim(), "0", "the command stage could not reach the model server");
      assert.notEqual(readFileSync(join(worktree, "command-body.txt"), "utf8").trim(), "OK");
      const liveFiles = readSettingsFiles(settingsDir);
      assert.equal(liveFiles.length, 2, "the agent and the command stage have separate settings files at the same time");
      const commandFile = liveFiles.find((file) => file.name !== agentFile.name);
      assert.ok(commandFile, "the command stage's settings file is there too");
      const commandFingerprint = JSON.stringify(commandFile.settings.network);
      const agentFingerprint = JSON.stringify(agentFile.settings.network);
      assert.notEqual(commandFingerprint, agentFingerprint, "the files hold different rules");
      assert.deepEqual(commandFile.settings.network.allowedDomains, [], "the command stage reaches no host");
      assert.equal(commandFile.settings.network.allowLocalBinding, undefined, "the command stage does not get allowLocalBinding");
      assert.equal(commandFile.settings.network.allowLocalPorts, undefined);
      assert.equal(
        readFileSync(join(worktree, "command-env.txt"), "utf8"),
        "localhost,127.0.0.1,::1|localhost,127.0.0.1,::1",
        "NO_PROXY is set inside srt",
      );
      assert.equal(model.connections(), 0, "the command stage made no connection to the model server");

      // Let the agent reach the model server, then it exits and its own file is removed while the command's remains
      writeFileSync(join(worktree, "go"), "1");
      await waitFor(() => existsSync(join(worktree, "agent-result.txt")), 20_000);
      assert.equal(readFileSync(join(worktree, "agent-result.txt"), "utf8"), "true", "the agent reached the model server");
      const agentEnv = JSON.parse(readFileSync(join(worktree, "agent-env.txt"), "utf8")) as { NO_PROXY: string; no_proxy: string };
      assert.equal(agentEnv.NO_PROXY, "localhost,127.0.0.1,::1");
      assert.equal(agentEnv.no_proxy, "localhost,127.0.0.1,::1");
      await waitFor(() => !existsSync(join(settingsDir, agentFile.name)), 10_000);
      assert.ok(existsSync(join(settingsDir, commandFile.name)), "the command stage's file stays while it runs");
      await commandProc.stop().catch(() => {});
      await commandProc.exit.catch(() => {});
      await waitFor(() => !existsSync(join(settingsDir, commandFile.name)), 10_000);
      commandProc = undefined;
      agentProc = undefined;
      assert.equal(readSettingsFiles(settingsDir).length, 0, "no settings file is left when its process ended");

      // pi gets its host but not allowLocalBinding
      piProc = sandbox.spawn("/bin/sh", ["-c", "sleep 20"], { stdin: "none", agent: "pi" });
      await waitFor(() => readSettingsFiles(settingsDir).length > 0, 10_000);
      const piFiles = readSettingsFiles(settingsDir);
      assert.equal(piFiles.length, 1);
      assert.ok(piFiles[0]!.settings.network.allowedDomains.includes(`${lan}:${model.port}`));
      assert.equal(piFiles[0]!.settings.network.allowLocalBinding, undefined);
      await piProc.stop().catch(() => {});
      await piProc.exit.catch(() => {});
      await waitFor(() => readSettingsFiles(settingsDir).length === 0, 10_000);
      piProc = undefined;
    } finally {
      for (const proc of [agentProc, commandProc, piProc]) {
        if (proc) {
          await proc.stop().catch(() => {});
          await proc.exit.catch(() => {});
        }
      }
      await sandbox.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "net-processes" });
      await stopHttpServer(model);
    }
  });
});
