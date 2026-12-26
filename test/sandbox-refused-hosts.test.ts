// Saying which host a sandbox refused: srt's debug lines are parsed and named once per stage in
// the run's log, removed from stage output and agent stderr without touching other stderr (also
// when lines arrive in pieces), and the docs say where to look.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmResult } from "../src/engine/types.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import { removePrivateRunDirs, type Sandbox } from "../src/exec/sandbox.ts";
import { filterSrtStderr, parseSrtBlockedHost, srtProvider } from "../src/exec/srt.ts";
import { IN_SANDBOX, SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const managers: RunManager[] = [];
const privateDirs: { repo: string; id: string }[] = [];

after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
  for (const { repo, id } of privateDirs) {
    try {
      removePrivateRunDirs(repo, id);
    } catch {
      // already removed
    }
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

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

async function waitFor(check: () => boolean, ms = 30_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function collect(stream: NodeJS.ReadableStream): { text: () => string } {
  let text = "";
  stream.on("data", (chunk: Buffer | string) => {
    text += typeof chunk === "string" ? chunk : chunk.toString();
  });
  return { text: () => text };
}

function writeFakeSrt(path: string, spawnPreamble: string, argsFile?: string): void {
  // srt --version answers the availability check; any other invocation runs the wrapped argv after
  // printing what the test wants on stderr, before executing the wrapped command.
  const recordArgs = argsFile ? `printf '%s\\n' "$@" > '${argsFile}'\n` : "";
  writeFileSync(
    path,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo 0.0.84
  exit 0
fi
${recordArgs}while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  shift
done
if [ "$1" = "--" ]; then
  shift
fi
${spawnPreamble}
exec "$@"
`,
    { mode: 0o755 },
  );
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

describe("srt refused hosts", () => {
  it("parses both blocked-connection lines, including bracketed IPv6 hosts", () => {
    assert.deepEqual(parseSrtBlockedHost("[SandboxDebug] Connection blocked to example.com:443"), { host: "example.com", port: 443 });
    assert.deepEqual(parseSrtBlockedHost("[SandboxDebug] HTTP request blocked to 192.168.1.5:8080\r"), { host: "192.168.1.5", port: 8080 });
    assert.deepEqual(parseSrtBlockedHost("[SandboxDebug] Connection blocked to [::1]:8443"), { host: "::1", port: 8443 });
    assert.equal(parseSrtBlockedHost("[SandboxDebug] Initializing sandbox..."), undefined);
    assert.equal(parseSrtBlockedHost("plain stderr"), undefined);
  });

  it("drops [SandboxDebug] lines including multi-line debug output, keeps other stderr as it is, also when a line arrives in pieces", async () => {
    const blocked: string[] = [];
    const filter = filterSrtStderr((host, port) => blocked.push(`${host}:${port}`), { originalCommandLines: 2 });
    let output = "";
    filter.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const end = new Promise<void>((resolve) => filter.once("end", () => resolve()));
    const chunks: (string | Buffer)[] = [
      "[Sand",
      "boxDebug] Connection blocked to split.example:443\n",
      "part of normal ",
      "stderr\n",
      "[SandboxDebug] {\n",
      '  "allowedHosts": ["example.com:443"]\n',
      "}\n",
      "[SandboxDebug] HTTP request ",
      "blocked to other.example:80\n",
      "[SandboxDebug] Original command: node -e 'a\n",
      "b\n",
      "c'\n",
      "other\r\n",
      "tail",
    ];
    for (const chunk of chunks) filter.write(chunk);
    filter.end();
    await end;
    assert.equal(output, "part of normal stderr\nother\r\ntail");
    assert.deepEqual(blocked, ["split.example:443", "other.example:80"]);
  });

  it("filters srt's stderr in the provider, passes --debug, and reports each refused host and port", async () => {
    const root = tempDir("agent-fab-refused-provider-");
    const worktree = join(root, "worktree");
    const home = join(root, "home");
    const tmpdir = join(root, "tmp");
    mkdirSync(worktree);
    const argsFile = join(root, "args.txt");
    const fakeSrt = join(root, "srt");
    writeFakeSrt(
      fakeSrt,
      `printf '[Sand' >&2
sleep 0.05
printf 'boxDebug] Connection blocked to split.example:443\\n' >&2
printf '[SandboxDebug] {\\n  "allowedHosts": []\\n}\\n' >&2
printf 'normal-' >&2
sleep 0.05
printf 'piece\\n' >&2`,
      argsFile,
    );
    const seen: string[] = [];
    let sandbox: Sandbox | undefined;
    try {
      await withEnv({ HOME: join(root, "person-home"), AGENT_FAB_SRT: fakeSrt }, async () => {
        sandbox = await srtProvider.open({ id: "refused-provider", worktree, home, tmpdir });
        const proc = sandbox.spawn("/bin/sh", ["-c", "echo command-out; echo command-err >&2"], {
          stdin: "none",
          onRefusedHost: (host, port) => seen.push(`${host}:${port}`),
        });
        const out = collect(proc.stdout);
        const err = collect(proc.stderr);
        const result = await proc.exit;
        assert.equal(result.code, 0);
        assert.equal(out.text(), "command-out\n");
        assert.equal(err.text(), "normal-piece\ncommand-err\n", "debug lines are gone and other stderr stays byte for byte");
        assert.deepEqual(seen, ["split.example:443"]);
        assert.match(readFileSync(argsFile, "utf8"), /^--debug$/m, "srt gets --debug so it names refused hosts");
      });
    } finally {
      await sandbox?.stopAll?.().catch(() => {});
      await srtProvider.remove({ id: "refused-provider" });
    }
  });

  it("names each refused host and port once per stage for command and agent stages, also across a thread session", { timeout: 60_000, skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-refused-run-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fakeSrt = join(root, "srt");
    writeFakeSrt(
      fakeSrt,
      `printf '[SandboxDebug] Connection blocked to refused.example:443\\n[SandboxDebug] HTTP request blocked to refused.example:443\\n[SandboxDebug] Connection blocked to other.example:8443\\n' >&2
printf '[SandboxDebug] {\\n  "allowedHosts": []\\n}\\n' >&2
printf 'normal-' >&2
sleep 0.02
printf 'stderr-piece\\n' >&2`,
    );
    // on Linux srt also needs these programs; the fake srt does not use them
    const tools = join(root, "bin");
    mkdirSync(tools);
    for (const name of ["bwrap", "socat", "rg"]) writeFileSync(join(tools, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fakePi = join(root, "fake-pi.mjs");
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
const prompts = [];
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: "done" };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  else if (cmd.type === "prompt") {
    const text = String(cmd.message ?? "");
    prompts.push(text);
    writeFileSync(join(process.cwd(), "prompt.txt"), prompts.join("\\n---\\n"));
    process.stderr.write("[SandboxDebug] Connection blocked to refused.example:443\\n");
    process.stderr.write("[SandboxDebug] HTTP request blocked to refused.example:443\\n");
    process.stderr.write("[SandboxDebug] Connection blocked to other.example:8443\\n");
    process.stderr.write("normal-agent-stderr\\n");
    send({ type: "response", id: cmd.id, success: true, data: {} });
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
    return;
  }
  send({ type: "response", id: cmd.id, success: true, data });
});
`,
      { mode: 0o755 },
    );
    const workflow = `digraph Refused {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  check [script="echo check-ok"]
  one [prompt="First turn", fidelity=full, thread_id=work]
  two [prompt="Second turn", fidelity=full, thread_id=work]
  start -> check -> one -> two -> exit
}`;
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "refused.dot"), workflow);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    await withEnv({ HOME: personHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined, AGENT_FAB_SRT: fakeSrt, AGENT_FAB_TEST_SRT_LINUX: "1", PATH: `${tools}${delimiter}${process.env.PATH ?? ""}` }, async () => {
      const backend = createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi });
      const m = new RunManager({ repo, backends: [backend], sandbox: "srt" });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "Refused")!;
      const state = await m.createRun(info.path, "Refused", { task: "Refused" });
      privateDirs.push({ repo, id: state.id });
      await waitFor(() => state.status !== "running", 60_000);
      assert.equal(state.status, "succeeded", state.error);
      const log = m.get(state.id)?.log ?? [];
      const text = log.map((entry) => entry.text).join("\n");
      assert.doesNotMatch(text, /\[SandboxDebug\]/);
      assert.doesNotMatch(text, /"allowedHosts"/);
      const refusals = log.filter((entry) => /refused host/.test(entry.text));
      const perNode = (nodeId: string) => refusals.filter((entry) => entry.nodeId === nodeId).map((entry) => entry.text).sort();
      for (const nodeId of ["check", "one", "two"]) {
        assert.deepEqual(perNode(nodeId), ["Sandbox: srt refused host other.example:8443", "Sandbox: srt refused host refused.example:443"], `once per host in stage ${nodeId}`);
      }
      // The command stage's output (and so the agent's prompt preamble) has the other stderr, no debug lines
      const commandText = log.filter((entry) => entry.kind === "command").map((entry) => entry.text).join("");
      assert.match(commandText, /normal-stderr-piece/);
      assert.match(commandText, /check-ok/);
      assert.doesNotMatch(commandText, /\[SandboxDebug\]|allowedHosts|refused\.example/);
      const prompt = readFileSync(join(state.worktree, "prompt.txt"), "utf8");
      assert.match(prompt, /normal-stderr-piece/);
      assert.doesNotMatch(prompt, /\[SandboxDebug\]|allowedHosts|refused\.example/);
      assert.match(prompt, /normal-agent-stderr|First turn|Second turn/);
      await m.discard(state.id);
    });
  });

  it("names a host that real srt refused in the run's log and keeps its debug lines out of the stage output", { timeout: 60_000 }, async (t) => {
    if (IN_SANDBOX) {
      t.skip("inside a sandbox: cannot start srt inside a sandbox");
      return;
    }
    const why = await srtProvider.unavailable();
    if (why) {
      t.skip(`srt is not available: ${why}`);
      return;
    }
    try {
      execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" });
    } catch {
      t.skip("curl is not available");
      return;
    }
    const root = tempDir("agent-fab-refused-real-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const workflow = `digraph RefusedReal {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  check [script="echo std-err >&2; curl -sS -m 10 http://blocked.invalid/ >/dev/null 2>&1 || true; echo ok"]
  start -> check -> exit
}`;
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "refused-real.dot"), workflow);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    await withEnv({ HOME: personHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const m = new RunManager({ repo, backends: [fakeBackend()], sandbox: "srt" });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "RefusedReal")!;
      const state = await m.createRun(info.path, "Refused real", { task: "Refused real" });
      privateDirs.push({ repo, id: state.id });
      await waitFor(() => state.status !== "running", 60_000);
      assert.equal(state.status, "succeeded", state.error);
      const log = m.get(state.id)?.log ?? [];
      const refusals = log.filter((entry) => /refused host/.test(entry.text) && entry.nodeId === "check");
      assert.equal(
        refusals.filter((entry) => entry.text.includes("blocked.invalid:80")).length,
        1,
        "the refused host and port is named once in the stage",
      );
      const text = log.map((entry) => entry.text).join("\n");
      assert.doesNotMatch(text, /\[SandboxDebug\]/);
      const commandText = log.filter((entry) => entry.kind === "command").map((entry) => entry.text).join("");
      assert.match(commandText, /std-err/);
      assert.doesNotMatch(commandText, /\[SandboxDebug\]/);
      await m.discard(state.id);
    });
  });
});
