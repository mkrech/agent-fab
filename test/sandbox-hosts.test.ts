// .board/config.json sandboxHosts: validation when the daemon starts, provider enforcement and the
// refusals, hosts for agents and command stages (and "*"), the run log and header, and
// check-research.sh's answer when a sandbox refuses a host.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Backlog } from "../src/board/backlog.ts";
import { readBoardConfig, sandboxHostProblem } from "../src/board/config.ts";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, Executors } from "../src/engine/types.ts";
import { runShell } from "../src/exec/local.ts";
import { isLoopbackIpAddress } from "../src/exec/sandbox-hosts.ts";
import { BoardApp } from "../src/tui/app.ts";
import { renderHeader } from "../src/tui/header.ts";
import { type TestBox, createTestBox } from "./box.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { git, makeRepo as makeRepoShared, strip, tempDir, waitFor } from "./helpers.ts";
import { fakeBackend } from "./sandbox-helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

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

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/check.dot": CHECK_WORKFLOW,
};

function makeRepo(files: Record<string, string> = {}): string {
  return makeRepoShared({ ...REPO_FILES, ...files });
}

function makeRepoWithConfig(config: Record<string, unknown>): string {
  return makeRepo({ ".board/config.json": `${JSON.stringify(config)}\n` });
}

function fakeProvider(
  id: string,
  options: {
    hostsBlocker?: (hosts: readonly string[]) => string | undefined;
    singleNetworkForAllProcesses?: boolean;
  } = {},
) {
  const provider: TestBox = { ...createTestBox({ id }), ...options };
  return { provider, opened: provider.opened };
}

function manager(options: ConstructorParameters<typeof RunManager>[0]): RunManager {
  const m = new RunManager(options);
  managers.push(m);
  return m;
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

const TICKET = ".scratch/feat/issues/01-what.md";
const DOC = "docs/research/feat/01-what.md";

describe("sandboxHosts configuration", () => {
  it("accepts host, host:port, wildcard and * forms", () => {
    const entries = ["registry.npmjs.org", "api.openai.com:443", "*.example.com", "*.example.com:8443", "*", "127.0.0.1:3000", "[::1]:8080", "192.168.1.50:8888"];
    for (const entry of entries) assert.equal(sandboxHostProblem(entry), undefined, entry);
    const repo = makeRepoWithConfig({ sandboxHosts: entries });
    assert.deepEqual(readBoardConfig(repo).sandboxHosts, entries);
  });

  it("accepts a host with a trailing dot and drops the dot in sandboxHosts", () => {
    for (const entry of ["registry.npmjs.org.", "registry.npmjs.org.:443", "*.example.com.", "*.example.com.:8443"]) {
      assert.equal(sandboxHostProblem(entry), undefined, entry);
    }
    const repo = makeRepoWithConfig({ sandboxHosts: ["registry.npmjs.org.", "registry.npmjs.org.:443", "*.example.com."] });
    assert.deepEqual(readBoardConfig(repo).sandboxHosts, ["registry.npmjs.org", "registry.npmjs.org:443", "*.example.com"]);
    for (const entry of [".", "..", "example.com..", "registry.npmjs.org.:"]) {
      assert.notEqual(sandboxHostProblem(entry), undefined, entry);
    }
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

  it("knows loopback and unspecified addresses in every notation, and keeps other addresses apart", () => {
    for (const ip of ["127.0.0.1", "127.2.3.4", "::1", "0.0.0.0", "::", "::ffff:127.0.0.1", "::ffff:7f00:1"]) assert.equal(isLoopbackIpAddress(ip), true, ip);
    for (const ip of ["192.168.1.50", "10.0.0.5", "172.16.0.1", "8.8.8.8", "2001:db8::1", "::ffff:192.168.1.5"]) assert.equal(isLoopbackIpAddress(ip), false, ip);
  });
});

describe("enforcing sandboxHosts", () => {
  it("refuses a run when the provider cannot enforce the setting, and says so", async () => {
    const repo = makeRepoWithConfig({ sandbox: "no-hosts", sandboxHosts: ["api.example.com"] });
    const provider = fakeProvider("no-hosts");
    const m = manager({ repo, backends: [fakeBackend()], sandboxProviders: [provider.provider] });
    const before = git(repo, "branch", "--list");
    await assert.rejects(
      m.createRun(join(repo, ".board", "workflows", "mini.dot"), "A", { task: "A" }),
      (err: Error) => /sandbox provider "no-hosts" cannot enforce "sandboxHosts"/.test(err.message) && err.message.includes("api.example.com"),
    );
    assert.equal(m.list().length, 0);
    assert.equal(git(repo, "branch", "--list"), before);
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


  it("says once in the run's log when loopback entries with a port open nothing on the host", async () => {
    const box = fakeProvider("box", { hostsBlocker: () => undefined });
    const repo = makeRepoWithConfig({
      sandbox: "box",
      sandboxHosts: ["127.0.0.1:11434", "[::1]:8080", "localhost:3000", "localhost", "registry.npmjs.org"],
    });
    const m = manager({ repo, executors: doneExecutors, sandboxProviders: [box.provider] });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Loopback", { task: "Loopback" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const notices = (m.get(state.id)?.log ?? []).filter((entry) => /opens nothing on the host/.test(entry.text));
    assert.equal(notices.length, 1, notices.map((entry) => entry.text).join("\n"));
    assert.match(notices[0]!.text, /127\.0\.0\.1:11434/);
    assert.match(notices[0]!.text, /\[::1\]:8080/);
    assert.match(notices[0]!.text, /localhost:3000/);
    assert.match(notices[0]!.text, /under box:/);
    await m.discard(state.id);
  });

  it("says once in the run's log which hosts the agents opened for the whole sandbox", async () => {
    const networkedBackend: AgentBackend = {
      id: "pi",
      sandboxNetwork: () => ({ hosts: ["192.168.1.50:8888", "models.opencode.ai"], localPorts: [11434] }),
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
    };
    const whole = fakeProvider("box", { hostsBlocker: () => undefined, singleNetworkForAllProcesses: true });
    const repo = makeRepoWithConfig({ sandbox: "box" });
    const m = manager({ repo, backends: [networkedBackend], sandboxProviders: [whole.provider] });
    const state = await m.createRun(join(repo, ".board", "workflows", "mini.dot"), "Whole", { task: "Whole" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const notices = (m.get(state.id)?.log ?? []).filter((entry) => /whole sandbox/.test(entry.text));
    assert.equal(notices.length, 1, notices.map((entry) => entry.text).join("\n"));
    assert.match(notices[0]!.text, /192\.168\.1\.50:8888/);
    assert.match(notices[0]!.text, /models\.opencode\.ai/);
    assert.match(notices[0]!.text, /loopback ports 11434/);
    assert.match(notices[0]!.text, /command stages/);
    await m.discard(state.id);

    const perProcess = fakeProvider("per-process", { hostsBlocker: () => undefined });
    const repo2 = makeRepoWithConfig({ sandbox: "per-process" });
    const m2 = manager({ repo: repo2, backends: [networkedBackend], sandboxProviders: [perProcess.provider] });
    const state2 = await m2.createRun(join(repo2, ".board", "workflows", "mini.dot"), "Split", { task: "Split" });
    await waitFor(() => state2.status !== "running");
    assert.equal(state2.status, "succeeded", state2.error);
    assert.doesNotMatch((m2.get(state2.id)?.log ?? []).map((entry) => entry.text).join("\n"), /whole sandbox/);
    await m2.discard(state2.id);
  });

  it("opens and logs only the hosts and loopback ports of the agents the workflow uses, and none for a git-only sandbox", async () => {
    const piBackend: AgentBackend = {
      id: "pi",
      sandboxNetwork: () => ({ hosts: ["192.168.1.50:8888"], localPorts: [11434] }),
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
    };
    const opencodeBackend: AgentBackend = {
      id: "opencode",
      sandboxNetwork: () => ({ hosts: ["api.github.com", "192.168.1.99:7777"], localPorts: [7777] }),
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
    };
    const whole = fakeProvider("box", { hostsBlocker: () => undefined, singleNetworkForAllProcesses: true });
    const workflow = `digraph PiOnly {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", agent="pi"]
  start -> implement -> exit
}`;
    const repo = makeRepo({
      ".board/config.json": `${JSON.stringify({ sandbox: "box" })}\n`,
      ".board/workflows/pi-only.dot": workflow,
    });
    const m = manager({ repo, backends: [piBackend, opencodeBackend], sandboxProviders: [whole.provider] });
    const state = await m.createRun(join(repo, ".board", "workflows", "pi-only.dot"), "Pi only", { task: "Pi only" });
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const run = whole.opened.find((opened) => opened.gitOnly !== true);
    assert.ok(run, "the run opened its sandbox");
    assert.deepEqual(Object.keys(run.agentNetworks ?? {}), ["pi"], "the unused opencode backend's network is not opened");
    assert.deepEqual(run.agentNetworks?.pi, { hosts: ["192.168.1.50:8888"], localPorts: [11434] });
    const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
    assert.match(log, /192\.168\.1\.50:8888/);
    assert.match(log, /loopback ports 11434/);
    assert.doesNotMatch(log, /api\.github\.com/);
    assert.doesNotMatch(log, /192\.168\.1\.99/);
    assert.doesNotMatch(log, /7777/);

    await waitFor(() => whole.provider.live.size === 0);
    state.box!.open = true; // something is not committed yet
    await m.diff(state.id);
    const gitOnly = whole.opened.find((opened) => opened.gitOnly === true);
    assert.ok(gitOnly, "a diff opens a git-only sandbox");
    assert.equal(gitOnly.agentNetworks, undefined, "a git-only sandbox gets no agent hosts and no loopback forwarder");
    await m.discard(state.id);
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

      assert.match(strip(renderHeader({ runs: [], repoLabel: "~/app", demo: false, filter: "", filterActive: false, sandbox: "box", sandboxHosts: ["*"] }, 160)), /hosts \* \(all hosts\)/);
      assert.doesNotMatch(strip(renderHeader({ runs: [], repoLabel: "~/app", demo: false, filter: "", filterActive: false, sandbox: "box", sandboxHosts: ["api.example.com"] }, 160)), /all hosts/);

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

describe("check-research.sh when a sandbox refuses a host", () => {
  it("does not take a refused host for a page that exists and says it cannot check whether the host exists", async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("request blocked\n");
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    try {
      const document = [
        "# What?",
        `## Short answer\nYes [1]`,
        "## Answers\n**2 + 3 is 5**\nIt is.",
        "## Comparison\n| a | b |",
        "## Tried out\nNothing.",
        "## Uncertain\nNone.",
        `## Sources\n- [1] http://127.0.0.1:${port}/page – a page`,
      ].join("\n\n");
      const repo = makeRepoShared({ [TICKET]: "# 01: What\n\n- [ ] 2 + 3 is 5\n", [DOC]: document });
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
