// .board/config.json sandboxHosts: validation when the daemon starts, provider enforcement and the
// refusals, hosts for agents and command stages under srt (and "*"), the run log and header, and
// check-research.sh's answer when a sandbox refuses a host.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect as netConnect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Backlog } from "../src/board/backlog.ts";
import { readBoardConfig, sandboxHostProblem } from "../src/board/config.ts";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, Executors, LlmResult } from "../src/engine/types.ts";
import { startAllowAllProxy } from "../src/exec/all-hosts-proxy.ts";
import { runShell } from "../src/exec/local.ts";
import { noneProvider, removePrivateRunDirs, type Sandbox, type SandboxProvider, type SandboxRun } from "../src/exec/sandbox.ts";
import { srtProvider } from "../src/exec/srt.ts";
import { BoardApp } from "../src/tui/app.ts";
import { renderHeader } from "../src/tui/header.ts";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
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
const strip = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(dir);
  return dir;
}

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const CHECK_WORKFLOW = `digraph Check {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  check [script="echo check"]
  start -> check -> exit
}`;

function makeRepo(files: Record<string, string> = {}): string {
  const root = tempDir("agent-fab-sandbox-hosts-");
  const repo = join(root, "app");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  const all: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/mini.dot": WORKFLOW,
    ".board/workflows/check.dot": CHECK_WORKFLOW,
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

function makeRepoWithConfig(config: Record<string, unknown>): string {
  return makeRepo({ ".board/config.json": `${JSON.stringify(config)}\n` });
}

function fakeBackend(): AgentBackend {
  return {
    id: "fake",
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

function fakeProvider(id: string, options: { hostsBlocker?: (hosts: readonly string[]) => string | undefined } = {}) {
  const opened: SandboxRun[] = [];
  const provider: SandboxProvider = {
    id,
    async unavailable() {
      return undefined;
    },
    ...(options.hostsBlocker ? { hostsBlocker: options.hostsBlocker } : {}),
    async open(run): Promise<Sandbox> {
      opened.push(run);
      const inner = await noneProvider.open(run);
      return {
        cwd: inner.cwd,
        ...(inner.home ? { home: inner.home } : {}),
        ...(inner.tmpdir ? { tmpdir: inner.tmpdir } : {}),
        spawn: inner.spawn,
      };
    },
    async remove() {},
  };
  return { provider, opened };
}

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function manager(options: ConstructorParameters<typeof RunManager>[0]): RunManager {
  const m = new RunManager(options);
  managers.push(m);
  return m;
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
  port: number;
  requests: () => number;
  urls: () => readonly string[];
  close: () => Promise<void>;
}

async function startServer(host: string): Promise<TestServer> {
  const requests: string[] = [];
  const server = createHttpServer((req, res) => {
    requests.push(req.url ?? "");
    res.end("OK");
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolveListen());
  });
  return {
    port: (server.address() as AddressInfo).port,
    requests: () => requests.length,
    urls: () => requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function openProxyClient(port: number): Promise<Socket> {
  const socket = netConnect({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  return socket;
}

async function runInSandbox(sandbox: Sandbox, script: string, options: { agent?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  const proc = sandbox.spawn("/bin/sh", ["-c", script], { stdin: "none", ...(options.agent ? { agent: options.agent } : {}) });
  let out = "";
  let err = "";
  proc.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  proc.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const result = await proc.exit;
  return { code: result.code, out, err };
}

function readSettings(dir: string): Array<{ network: { allowedDomains: string[]; allowLocalPorts?: number[]; allowLocalBinding?: boolean; httpProxyPort?: number; socksProxyPort?: number } }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as { network: { allowedDomains: string[]; allowLocalPorts?: number[]; allowLocalBinding?: boolean; httpProxyPort?: number; socksProxyPort?: number } });
}

const TICKET = ".scratch/feat/issues/01-what.md";
const DOC = "docs/research/feat/01-what.md";

describe("sandboxHosts configuration", () => {
  it("accepts host, host:port, wildcard and * forms", () => {
    const entries = ["registry.npmjs.org", "api.openai.com:443", "*.example.com", "*.example.com:8443", "*", "127.0.0.1:3000", "[::1]:8080", "192.168.1.50:8888"];
    for (const entry of entries) assert.equal(sandboxHostProblem(entry), undefined, entry);
    const repo = makeRepoWithConfig({ sandboxHosts: entries });
    assert.deepEqual(readBoardConfig(repo).sandboxHosts, entries);
  });

  it("refuses entries that are not hosts, naming the entry when the daemon starts", () => {
    const bad = ["https://example.com", "/etc/passwd", "example.com/path", "", "   ", "example.com:", ":443", "example.com:99999", "example.com:abc", "*example.com", "*.", "foo*bar.example.com", "a b", "user@example.com"];
    for (const entry of bad) {
      const repo = makeRepoWithConfig({ sandboxHosts: [entry] });
      assert.throws(
        () => readBoardConfig(repo),
        (err: Error) => /sandboxHosts/.test(err.message) && err.message.includes(JSON.stringify(entry)),
        `entry ${JSON.stringify(entry)} is refused and named`,
      );
    }
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandboxHosts": "example.com" }\n' })), /sandboxHosts must be a list/);
    assert.throws(() => readBoardConfig(makeRepo({ ".board/config.json": '{ "sandboxHosts": [3] }\n' })), /sandboxHosts entry 3/);

    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const repo = makeRepoWithConfig({ sandboxHosts: ["https://example.com/page"] });
    const r = spawnSync(process.execPath, [bin, "serve", repo], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /sandboxHosts/);
    assert.ok(r.stderr.includes("https://example.com/page"), "the refused entry is in the message");
  });
});

describe("enforcing sandboxHosts", () => {
  it("refuses a run when the provider cannot enforce the setting, and says so", async () => {
    const repo = makeRepoWithConfig({ sandbox: "no-hosts", sandboxHosts: ["api.example.com"] });
    const provider = fakeProvider("no-hosts");
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [provider.provider] });
    const before = git(repo, "worktree", "list");
    await assert.rejects(
      m.createRun(join(repo, ".board", "workflows", "mini.dot"), "A", { task: "A" }),
      (err: Error) => /sandbox provider "no-hosts" cannot enforce "sandboxHosts"/.test(err.message) && err.message.includes("api.example.com"),
    );
    assert.equal(m.list().length, 0);
    assert.equal(git(repo, "worktree", "list"), before);
  });

  it("passes the named hosts to a provider that enforces them, and refuses when it says why it cannot", { skip: SKIP_IN_SANDBOX }, async () => {
    const accepts = fakeProvider("accepts", { hostsBlocker: () => undefined });
    const repo = makeRepoWithConfig({ sandbox: "accepts", sandboxHosts: ["api.example.com:443", "*.example.com"] });
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [accepts.provider] });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "A", { task: "A" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(accepts.opened[0]?.sandboxHosts, ["api.example.com:443", "*.example.com"]);
    await m.discard(state.id);

    const refuses = fakeProvider("refuses", { hostsBlocker: () => "it only knows single hosts" });
    const repo2 = makeRepoWithConfig({ sandbox: "refuses", sandboxHosts: ["*.example.com"] });
    const m2 = manager({ repo: repo2, backends: [fakeBackend()], sandboxProviders: [refuses.provider] });
    await assert.rejects(
      m2.createRun(join(repo2, ".board", "workflows", "mini.dot"), "B", { task: "B" }),
      (err: Error) => /cannot enforce "sandboxHosts"/.test(err.message) && /it only knows single hosts/.test(err.message),
    );
  });

  it("has no effect with none: the run starts and reaches a host that is not named", async () => {
    const server = await startServer("127.0.0.1");
    try {
      const check = `digraph Check {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  check [script="curl -sS -m 10 --fail http://127.0.0.1:${server.port}/ >/dev/null && echo reached"]
  start -> check -> exit
}`;
      const repo = makeRepo({
        ".board/config.json": `${JSON.stringify({ sandbox: "none", sandboxHosts: ["api.example.com"] })}\n`,
        ".board/workflows/check.dot": check,
      });
      const m = manager({ repo, backends: [fakeBackend()] });
      const state = await m.createRun(join(repo, ".board", "workflows", "check.dot"), "None", { task: "None" });
      await waitFor(() => state.status !== "running");
      assert.equal(state.status, "succeeded", state.error);
      assert.ok(server.requests() >= 1, "the command stage reached an unnamed host");
      await m.discard(state.id);
    } finally {
      await server.close();
    }
  });

  it("does not mention * in the run's log or on the header when sandbox is none", async () => {
    const repo = makeRepoWithConfig({ sandbox: "none", sandboxHosts: ["*"] });
    const m = manager({ repo, backends: [fakeBackend()] });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "None star", { task: "None star" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
    assert.doesNotMatch(log, /all hosts|sandboxHosts/);
    const app = new BoardApp({
      manager: m,
      tui: { requestRender() {} },
      terminal: { rows: 40, columns: 160 },
      demo: false,
      onQuit: () => {},
      backlog: new Backlog(repo),
    });
    assert.doesNotMatch(strip(app.render(160)), /all hosts|hosts \*/);
    assert.doesNotMatch(
      strip(renderHeader({ runs: [], repoLabel: "~/app", demo: false, filter: "", filterActive: false, sandbox: "none", sandboxHosts: ["*"] }, 160)),
      /all hosts|hosts \*/,
    );
    await m.discard(state.id);
  });

  const doneExecutors = (): Executors => ({
    async openSession() {
      return {
        async prompt() {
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
  });

  it("says once in the run's log that a bare localhost reaches every server on this machine", async () => {
    const accepts = fakeProvider("accepts", { hostsBlocker: () => undefined });
    const repo = makeRepoWithConfig({ sandbox: "accepts", sandboxHosts: ["registry.npmjs.org", "localhost"] });
    const m = manager({ repo, executors: doneExecutors, sandboxProviders: [accepts.provider] });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Local", { task: "Local" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const notices = (m.get(state.id)?.log ?? []).filter((entry) => /every server on this machine/.test(entry.text));
    assert.equal(notices.length, 1, notices.map((entry) => entry.text).join("\n"));
    assert.match(notices[0]!.text, /localhost/);
    assert.match(notices[0]!.text, /allowLocalBinding/);
    await m.discard(state.id);

    for (const sandboxHosts of [["localhost:8080"], ["registry.npmjs.org"]]) {
      const other = makeRepoWithConfig({ sandbox: "accepts", sandboxHosts });
      const m2 = manager({ repo: other, executors: doneExecutors, sandboxProviders: [accepts.provider] });
      const run = await m2.createRun(join(other, ".board", "workflows", "mini.dot"), "Other", { task: "Other" });
      await waitFor(() => run.status !== "running");
      assert.equal(run.status, "succeeded", run.error);
      const log = (m2.get(run.id)?.log ?? []).map((entry) => entry.text).join("\n");
      assert.doesNotMatch(log, /every server on this machine/, sandboxHosts.join(", "));
      await m2.discard(run.id);
    }
  });

  it("says in the run's log and on the board's header when sandboxHosts is [\"*\"]", async () => {
    const server = await startServer("127.0.0.1");
    try {
      const repo = makeRepoWithConfig({ sandbox: "accepts", sandboxHosts: ["*"] });
      const accepts = fakeProvider("accepts", { hostsBlocker: () => undefined });
      const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [accepts.provider] });
      const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "All", { task: "All" });
      await waitFor(() => state.status !== "running");
      assert.equal(state.status, "succeeded", state.error);
      const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
      assert.match(log, /sandboxHosts/);
      assert.match(log, /all hosts/);
      await m.discard(state.id);

      assert.match(strip(renderHeader({ runs: [], repoLabel: "~/app", demo: false, filter: "", filterActive: false, sandbox: "srt", sandboxHosts: ["*"] }, 160)), /hosts \* \(all hosts\)/);
      assert.doesNotMatch(strip(renderHeader({ runs: [], repoLabel: "~/app", demo: false, filter: "", filterActive: false, sandbox: "srt", sandboxHosts: ["api.example.com"] }, 160)), /all hosts/);

      const m2 = manager({ repo, backends: [fakeBackend()], sandboxProviders: [accepts.provider] });
      const app = new BoardApp({
        manager: m2,
        tui: { requestRender() {} },
        terminal: { rows: 40, columns: 160 },
        demo: false,
        onQuit: () => {},
        backlog: new Backlog(repo),
      });
      assert.match(strip(app.render(160)), /hosts \* \(all hosts\)/);
    } finally {
      await server.close();
    }
  });
});

describe("sandboxHosts under srt", () => {
  it("opens the named hosts for every process, in addition to an agent's model hosts", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-hosts-");
    const worktree = join(root, "work");
    const home = join(root, "home");
    const tmpdir = join(root, "tmp");
    mkdirSync(worktree);
    mkdirSync(home);
    mkdirSync(tmpdir);
    const allowed = await startServer("127.0.0.1");
    const model = await startServer("127.0.0.1");
    const decoy = await startServer("127.0.0.1");
    const sandbox = await srtProvider.open({
      id: "hosts-settings",
      worktree,
      home,
      tmpdir,
      sandboxHosts: ["registry.npmjs.org", "*.example.com:443", "127.example.com", "127.example.com:443", "127.0.0.1:" + allowed.port],
      agentNetworks: { fake: { localPorts: [model.port] } },
    });
    try {
      const proc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none", agent: "fake" });
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length > 0);
      const files = readSettings(join(dirname(home), "srt-settings"));
      assert.equal(files.length, 1);
      const settings = files[0]!;
      assert.ok(settings.network.allowedDomains.includes("registry.npmjs.org"));
      assert.ok(settings.network.allowedDomains.includes("*.example.com:443"));
      assert.ok(settings.network.allowedDomains.includes("127.example.com"), "127.example.com is a host name, not loopback");
      assert.ok(settings.network.allowedDomains.includes("127.example.com:443"), "127.example.com:443 is a host name, not loopback");
      assert.equal(settings.network.allowLocalBinding, undefined, "a host name starting with 127 does not open localhost");
      assert.ok(settings.network.allowLocalPorts?.includes(allowed.port), "the named loopback port is open");
      assert.ok(settings.network.allowLocalPorts?.includes(model.port), "the agent keeps its model port");
      await proc.stop().catch(() => {});
      await proc.exit.catch(() => {});
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 0);

      // A command stage gets the run's hosts but not the agent's model port
      const command = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none" });
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 1);
      const commandSettings = readSettings(join(dirname(home), "srt-settings"))[0]!;
      for (const host of ["registry.npmjs.org", "*.example.com:443", "127.example.com", "127.example.com:443"]) {
        assert.ok(commandSettings.network.allowedDomains.includes(host), `the command stage's allowedDomains has ${host}`);
      }
      assert.ok(commandSettings.network.allowLocalPorts?.includes(allowed.port));
      assert.ok(!commandSettings.network.allowLocalPorts?.includes(model.port), "the command stage has no model port");
      await command.stop().catch(() => {});
      await command.exit.catch(() => {});
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 0);

      // Reachability: the named loopback port works, the decoy stays closed
      const reach = await (async () => {
        const p = sandbox.spawn("/bin/sh", ["-c", `curl -sS -m 10 --fail http://127.0.0.1:${allowed.port}/ && echo reached; curl -sS -m 5 --fail http://127.0.0.1:${decoy.port}/ && echo decoy`], { stdin: "none" });
        let out = "";
        p.stdout.on("data", (d: Buffer) => (out += d.toString()));
        p.stderr.on("data", () => {});
        await p.exit;
        return out;
      })();
      assert.match(reach, /reached/);
      assert.doesNotMatch(reach, /decoy/);
      assert.ok(allowed.requests() >= 1);
      assert.equal(decoy.requests(), 0);
    } finally {
      await sandbox.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "hosts-settings" });
      await Promise.all([allowed.close(), model.close(), decoy.close()]);
    }
  });

  it("reaches a named non-loopback host from agents and command stages, and refuses an IP for a hostname-only entry", async (t) => {
    if (!(await srtReady(t))) return;
    const lan = lanAddress();
    if (!lan) {
      t.skip("no IPv4 address in the local network on this machine");
      return;
    }
    const root = tempDir("agent-fab-srt-hosts-nonloop-");
    const worktree = join(root, "work");
    const home = join(root, "home");
    const tmpdir = join(root, "tmp");
    mkdirSync(worktree);
    mkdirSync(home);
    mkdirSync(tmpdir);
    const named = await startServer(lan);
    const decoy = await startServer(lan);
    const model = await startServer(lan);
    const sandbox = await srtProvider.open({
      id: "hosts-nonloop",
      worktree,
      home,
      tmpdir,
      sandboxHosts: [`${lan}:${named.port}`, "registry.npmjs.org", "*.example.com:443"],
      agentNetworks: { fake: { hosts: [`${lan}:${model.port}`] } },
    });
    try {
      // The agent gets the run's hosts plus its model host; the command stage gets only the run's hosts
      const agentProc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none", agent: "fake" });
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 1);
      const agentSettings = readSettings(join(dirname(home), "srt-settings"))[0]!;
      for (const host of [`${lan}:${named.port}`, "registry.npmjs.org", "*.example.com:443", `${lan}:${model.port}`]) {
        assert.ok(agentSettings.network.allowedDomains.includes(host), `the agent's allowedDomains has ${host}`);
      }
      await agentProc.stop().catch(() => {});
      await agentProc.exit.catch(() => {});
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 0);

      const commandProc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none" });
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 1);
      const commandSettings = readSettings(join(dirname(home), "srt-settings"))[0]!;
      for (const host of [`${lan}:${named.port}`, "registry.npmjs.org", "*.example.com:443"]) {
        assert.ok(commandSettings.network.allowedDomains.includes(host), `the command stage's allowedDomains has ${host}`);
      }
      assert.ok(!commandSettings.network.allowedDomains.includes(`${lan}:${model.port}`), "the command stage has no model host");
      await commandProc.stop().catch(() => {});
      await commandProc.exit.catch(() => {});
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length === 0);

      const url = `http://${lan}:${named.port}/named`;
      const fromAgent = await runInSandbox(sandbox, `curl -sS -m 10 --fail ${url} && echo agent-reached`, { agent: "fake" });
      assert.match(fromAgent.out, /agent-reached/, fromAgent.err);
      const fromCommand = await runInSandbox(sandbox, `curl -sS -m 10 --fail ${url} && echo command-reached`);
      assert.match(fromCommand.out, /command-reached/, fromCommand.err);
      assert.ok(named.requests() >= 2, "the named host got the agent's and the command stage's requests");

      // Another port of the same host, and any other host, stays closed
      const refused = await runInSandbox(sandbox, `curl -sS -m 10 --fail http://${lan}:${decoy.port}/ && echo decoy`);
      assert.doesNotMatch(refused.out, /decoy/);
      assert.notEqual(refused.code, 0);
      assert.equal(decoy.requests(), 0);
    } finally {
      await sandbox.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "hosts-nonloop" });
    }

    // A hostname-only entry does not open that host by its IP address either
    const root2 = tempDir("agent-fab-srt-hosts-hostname-only-");
    const worktree2 = join(root2, "work");
    const home2 = join(root2, "home");
    const tmpdir2 = join(root2, "tmp");
    mkdirSync(worktree2);
    mkdirSync(home2);
    mkdirSync(tmpdir2);
    const hostnameOnly = await srtProvider.open({
      id: "hosts-hostname-only",
      worktree: worktree2,
      home: home2,
      tmpdir: tmpdir2,
      sandboxHosts: ["example.com"],
    });
    try {
      const byIp = await runInSandbox(hostnameOnly, `curl -sS -m 10 --fail http://${lan}:${decoy.port}/ && echo ip-reached`);
      assert.doesNotMatch(byIp.out, /ip-reached/);
      assert.notEqual(byIp.code, 0, "a host added by name does not allow its IP address");
      assert.equal(decoy.requests(), 0);
    } finally {
      await hostnameOnly.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "hosts-hostname-only" });
      await Promise.all([named.close(), decoy.close(), model.close()]);
    }
  });

  it("refuses single-label host names under srt, which its allowlist cannot express", async () => {
    assert.match(srtProvider.hostsBlocker?.(["intranet"]) ?? "", /single-label.*intranet/);
    assert.equal(
      srtProvider.hostsBlocker?.(["example.com", "*.example.com:443", "127.example.com", "127.example.com:443", "127.0.0.1:3000", "localhost", "[::1]:80", "*"]),
      undefined,
    );
    const repo = makeRepoWithConfig({ sandbox: "srt", sandboxHosts: ["intranet"] });
    const m = manager({ repo, backends: [fakeBackend()] });
    const before = git(repo, "worktree", "list");
    await assert.rejects(
      m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Single label", { task: "Single label" }),
      (err: Error) =>
        /sandbox provider "srt" cannot enforce "sandboxHosts"/.test(err.message) && err.message.includes("intranet") && /single-label/.test(err.message),
    );
    assert.equal(m.list().length, 0);
    assert.equal(git(repo, "worktree", "list"), before);
  });

  it("allows every host with [\"*\"] through the allow-all proxy and says so in the settings", async (t) => {
    if (!(await srtReady(t))) return;
    const lan = lanAddress();
    const root = tempDir("agent-fab-srt-hosts-all-");
    const worktree = join(root, "work");
    const home = join(root, "home");
    const tmpdir = join(root, "tmp");
    mkdirSync(worktree);
    mkdirSync(home);
    mkdirSync(tmpdir);
    const one = await startServer(lan ?? "127.0.0.1");
    const two = await startServer("127.0.0.1");
    let ipv6: TestServer | undefined;
    try {
      ipv6 = await startServer("::1");
    } catch {
      // no IPv6 loopback on this machine
    }
    const sandbox = await srtProvider.open({
      id: "hosts-all",
      worktree,
      home,
      tmpdir,
      sandboxHosts: ["*"],
    });
    try {
      const proc = sandbox.spawn("/bin/sh", ["-c", "sleep 30"], { stdin: "none" });
      await waitFor(() => readSettings(join(dirname(home), "srt-settings")).length > 0);
      const settings = readSettings(join(dirname(home), "srt-settings"))[0]!;
      assert.deepEqual(settings.network.allowedDomains, []);
      assert.equal(settings.network.allowLocalBinding, true);
      assert.ok(settings.network.httpProxyPort && settings.network.socksProxyPort === settings.network.httpProxyPort);
      await proc.stop().catch(() => {});
      await proc.exit.catch(() => {});

      const target = `http://${lan ?? "127.0.0.1"}:${one.port}/`;
      const commands = [
        `curl -sS -m 10 --fail ${target} && echo first`,
        `curl -sS -m 10 --fail http://127.0.0.1:${two.port}/ && echo second`,
      ];
      if (ipv6) commands.push(`NO_PROXY= no_proxy= curl -sS -m 10 --fail http://[::1]:${ipv6.port}/ipv6 && echo third`);
      const p = sandbox.spawn("/bin/sh", ["-c", commands.join("; ")], { stdin: "none" });
      let out = "";
      let err = "";
      p.stdout.on("data", (d: Buffer) => (out += d.toString()));
      p.stderr.on("data", (d: Buffer) => (err += d.toString()));
      const result = await p.exit;
      assert.equal(result.code, 0, `${out}${err}`);
      assert.match(out, /first/);
      assert.match(out, /second/);
      assert.ok(one.requests() >= 1);
      assert.ok(two.requests() >= 1);
      if (ipv6) {
        assert.match(out, /third/, `${out}${err}`);
        assert.ok(ipv6.urls().includes("/ipv6"));
      }
    } finally {
      await sandbox.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "hosts-all" });
      await Promise.all([one.close(), two.close(), ...(ipv6 ? [ipv6.close()] : [])]);
    }
  });
});

describe("the allow-all proxy", () => {
  it("forwards plain HTTP, CONNECT tunnels and SOCKS5 connections", async () => {
    const proxy = await startAllowAllProxy();
    const server = await startServer("127.0.0.1");
    const sockets: import("node:net").Socket[] = [];
    const open = async (): Promise<import("node:net").Socket> => {
      const socket = netConnect({ host: "127.0.0.1", port: proxy.port });
      sockets.push(socket);
      socket.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return socket;
    };
    try {
      // Plain HTTP proxy request (absolute-form URL)
      const plain = await open();
      let plainText = "";
      plain.on("data", (chunk: Buffer) => (plainText += chunk.toString("latin1")));
      plain.write(`GET http://127.0.0.1:${server.port}/plain HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => plainText.includes("OK"));
      assert.match(plainText, /^HTTP\/1\.1 200/);
      plain.destroy();

      // HTTP CONNECT tunnel (the path HTTPS clients use)
      const tunnel = await open();
      let tunnelText = "";
      tunnel.on("data", (chunk: Buffer) => (tunnelText += chunk.toString("latin1")));
      tunnel.write(`CONNECT 127.0.0.1:${server.port} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n\r\n`);
      await waitFor(() => tunnelText.includes("\r\n\r\n"));
      assert.match(tunnelText, /^HTTP\/1\.1 200/);
      tunnelText = "";
      tunnel.write(`GET /through-connect HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => tunnelText.includes("OK"));
      tunnel.destroy();

      // SOCKS5 with an IPv4 address
      const socks = await open();
      let socksBytes = Buffer.alloc(0);
      socks.on("data", (chunk: Buffer) => {
        socksBytes = Buffer.concat([socksBytes, chunk]);
      });
      socks.write(Buffer.from([5, 1, 0]));
      await waitFor(() => socksBytes.length >= 2);
      assert.deepEqual([...socksBytes.subarray(0, 2)], [5, 0]);
      socksBytes = socksBytes.subarray(2);
      socks.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, (server.port >> 8) & 255, server.port & 255]));
      await waitFor(() => socksBytes.length >= 10);
      assert.deepEqual([...socksBytes.subarray(0, 10)], [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
      socksBytes = socksBytes.subarray(10);
      socks.write(`GET /through-socks HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => socksBytes.toString("utf8").includes("OK"));
      socks.destroy();

      // SOCKS5 with a domain name
      const socksDomain = await open();
      let domainBytes = Buffer.alloc(0);
      socksDomain.on("data", (chunk: Buffer) => {
        domainBytes = Buffer.concat([domainBytes, chunk]);
      });
      socksDomain.write(Buffer.from([5, 1, 0]));
      await waitFor(() => domainBytes.length >= 2);
      assert.deepEqual([...domainBytes.subarray(0, 2)], [5, 0]);
      domainBytes = domainBytes.subarray(2);
      const hostname = Buffer.from("localhost");
      socksDomain.write(
        Buffer.concat([Buffer.from([5, 1, 0, 3, hostname.length]), hostname, Buffer.from([(server.port >> 8) & 255, server.port & 255])]),
      );
      await waitFor(() => domainBytes.length >= 10);
      assert.deepEqual([...domainBytes.subarray(0, 10)], [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
      domainBytes = domainBytes.subarray(10);
      socksDomain.write(`GET /through-socks-domain HTTP/1.1\r\nHost: localhost:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => domainBytes.toString("utf8").includes("OK"));
      socksDomain.destroy();

      assert.deepEqual([...server.urls()].sort(), ["/plain", "/through-connect", "/through-socks", "/through-socks-domain"]);
    } finally {
      for (const socket of sockets) socket.destroy();
      await proxy.close();
      await server.close();
    }
  });

  it("answers bad CONNECT ports and SOCKS5 hosts with an error and keeps serving", async () => {
    const proxy = await startAllowAllProxy();
    const server = await startServer("127.0.0.1");
    try {
      // A CONNECT port over 65535 is refused with 400 instead of throwing out of the handler
      const connect = await openProxyClient(proxy.port);
      let connectText = "";
      connect.on("data", (chunk: Buffer) => (connectText += chunk.toString("latin1")));
      connect.write("CONNECT example.invalid:99999 HTTP/1.1\r\nHost: example.invalid:99999\r\n\r\n");
      await waitFor(() => connectText.includes("\r\n\r\n"));
      assert.match(connectText, /^HTTP\/1\.1 400 /);
      connect.destroy();

      // A plain HTTP request with a bad port is refused with 400 too
      const plain = await openProxyClient(proxy.port);
      let plainText = "";
      plain.on("data", (chunk: Buffer) => (plainText += chunk.toString("latin1")));
      plain.write(`GET http://127.0.0.1:99999/ HTTP/1.1\r\nHost: 127.0.0.1:99999\r\nConnection: close\r\n\r\n`);
      await waitFor(() => plainText.includes("\r\n\r\n"));
      assert.match(plainText, /^HTTP\/1\.1 400 /);
      plain.destroy();

      // A SOCKS5 request whose host makes net.connect throw gets a failure reply, not a crash
      const socks = await openProxyClient(proxy.port);
      let socksBytes = Buffer.alloc(0);
      socks.on("data", (chunk: Buffer) => {
        socksBytes = Buffer.concat([socksBytes, chunk]);
      });
      socks.write(Buffer.from([5, 1, 0]));
      await waitFor(() => socksBytes.length >= 2);
      assert.deepEqual([...socksBytes.subarray(0, 2)], [5, 0]);
      socksBytes = socksBytes.subarray(2);
      const badHost = Buffer.from("a\0b");
      socks.write(
        Buffer.concat([Buffer.from([5, 1, 0, 3, badHost.length]), badHost, Buffer.from([(server.port >> 8) & 255, server.port & 255])]),
      );
      await waitFor(() => socksBytes.length >= 2);
      assert.deepEqual([...socksBytes.subarray(0, 2)], [5, 1], "SOCKS5 failure reply");
      socks.destroy();

      // ... and the proxy still answers the next request
      const after = await openProxyClient(proxy.port);
      let afterText = "";
      after.on("data", (chunk: Buffer) => (afterText += chunk.toString("latin1")));
      after.write(`GET http://127.0.0.1:${server.port}/after HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => afterText.includes("OK"));
      assert.match(afterText, /^HTTP\/1\.1 200/);
      after.destroy();
      assert.ok(server.urls().includes("/after"));
    } finally {
      await proxy.close();
      await server.close();
    }
  });

  it("forwards plain HTTP to an IPv6 literal", async (t) => {
    const proxy = await startAllowAllProxy();
    let server: TestServer;
    try {
      server = await startServer("::1");
    } catch (err) {
      await proxy.close();
      t.skip(`IPv6 loopback is not available: ${(err as Error).message}`);
      return;
    }
    const socket = netConnect({ host: "127.0.0.1", port: proxy.port });
    try {
      socket.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      let text = "";
      socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
      socket.write(`GET http://[::1]:${server.port}/ipv6 HTTP/1.1\r\nHost: [::1]:${server.port}\r\nConnection: close\r\n\r\n`);
      await waitFor(() => text.includes("OK"));
      assert.match(text, /^HTTP\/1\.1 200/);
      assert.deepEqual([...server.urls()], ["/ipv6"]);
    } finally {
      socket.destroy();
      await proxy.close();
      await server.close();
    }
  });
});

describe("check-research.sh when a sandbox refuses a host", () => {
  it("does not take a refused host for a page that exists and says it cannot check whether the host exists", async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(403, { "Content-Type": "text/plain", "X-Proxy-Error": "blocked-by-allowlist" });
      res.end("Connection blocked by network allowlist\n");
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    try {
      const repo = tempDir("agent-fab-research-refused-");
      mkdirSync(join(repo, ".scratch", "feat", "issues"), { recursive: true });
      mkdirSync(join(repo, "docs", "research", "feat"), { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      const ticketText = "# 01: What\n\n- [ ] 2 + 3 is 5\n";
      writeFileSync(join(repo, TICKET), ticketText);
      const document = [
        "# What?",
        `## Short answer\nYes [1]`,
        "## Answers\n**2 + 3 is 5**\nIt is.",
        "## Comparison\n| a | b |",
        "## Tried out\nNothing.",
        "## Uncertain\nNone.",
        `## Sources\n- [1] http://127.0.0.1:${port}/page – a page`,
      ].join("\n\n");
      writeFileSync(join(repo, DOC), document);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");
      const template = readFileSync(join(import.meta.dirname, "..", "examples", "workflows", "scripts", "ticket", "check-research.sh"), "utf8");
      const script = template.replace("{{ inputs.ticket }}", TICKET);
      const result = await runShell({
        cwd: repo,
        script,
        language: "shell",
        env: { TMPDIR: tempDir("agent-fab-research-tmp-"), AGENT_FAB_SANDBOX_PROCESS: "marker" },
        signal: new AbortController().signal,
        onOutput: () => {},
      });
      assert.equal(result.exitCode, 0, result.output);
      assert.match(result.output, /cannot check whether the host exists/);
      assert.doesNotMatch(result.output, /does not exist|no such host/);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
