// The home and named variables of a sandboxed run: .board/config.json validation, the home in the
// run's box (surviving a restart, removed with the run), the environment of agents and commands,
// agent settings copies/links, and the bundled scripts' mktemp in TMPDIR.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager, BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { type BoardConfig, readBoardConfig, writeBoardConfig } from "../src/board/config.ts";
import type { AgentBackend, LlmResult, LlmSessionOptions } from "../src/engine/types.ts";
import { AcpSession, createClaudeBackend, createOpencodeBackend } from "../src/exec/acp.ts";
import {
  claudeConfigSource,
  opencodeAuthSource,
  opencodeConfigSource,
  piAgentDir,
  piAgentSource,
  piSessionsDir,
  preparedPaths,
  prepareClaudeHome,
  prepareOpencodeHome,
  preparePiHome,
} from "../src/exec/agent-sandbox.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import { removeNoFollow } from "../src/exec/private-fs.ts";
import { type Sandbox, type SandboxSpawnOptions, sandboxEnvironment } from "../src/exec/sandbox.ts";
import { wrapChild } from "../src/exec/wrap-child.ts";
import { runShell } from "../src/exec/local.ts";
import { createTestBox } from "./box.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { SHORT_TMP, shortTmp } from "./short-tmp.ts";
import { fakeBackend } from "./sandbox-helpers.ts";
import { makeRepo as makeRepoShared, tempDir, waitFor, withEnv } from "./helpers.ts";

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

const ENV_WORKFLOW = `digraph Env {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  agent [prompt="hi"]
  cmd [script="env > cmd-env.txt"]
  start -> agent -> cmd -> exit
}`;

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/env.dot": ENV_WORKFLOW,
};

function makeRepo(files: Record<string, string> = {}): string {
  return makeRepoShared({ ...REPO_FILES, ...files });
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

describe(".board/config.json sandboxEnv", () => {
  it("reads names, trims them, and writes them back", () => {
    const repo = makeRepo({
      ".board/config.json": JSON.stringify({ sandboxEnv: [" OPENAI_API_KEY ", "HOME_TEST_FOR_SANDBOX"], sandbox: "none" }),
    });
    assert.deepEqual(readBoardConfig(repo), {
      sandbox: "none",
      sandboxEnv: ["OPENAI_API_KEY", "HOME_TEST_FOR_SANDBOX"],
    });
    const written = makeRepo();
    writeBoardConfig(written, { agent: "pi", sandboxEnv: ["A"] });
    assert.deepEqual(readBoardConfig(written), { agent: "pi", sandboxEnv: ["A"] });
    assert.deepEqual(readBoardConfig(makeRepo({ ".board/config.json": '{"sandboxEnv": []}\n' })), { sandboxEnv: [] });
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
    ]) {
      const repo = makeRepoWithConfig(config);
      assert.throws(() => readBoardConfig(repo), /sandboxEnv/, JSON.stringify(config));
    }
    const repo = makeRepo({ ".board/config.json": '{"sandboxEnv": ["OPENAI_API_KEY=sk-secret"]}\n' });
    assert.throws(() => readBoardConfig(repo), (err: Error) => /sandboxEnv/.test(err.message) && /names only/.test(err.message) && !err.message.includes("sk-secret"));
  });

  it("refuses names in sandboxEnv that the box sets itself, and logins that stay on the host", () => {
    for (const name of ["PATH", "HOME", "TMPDIR", "SHELL", "XDG_CONFIG_HOME", "GIT_CONFIG_COUNT", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "AGENT_FAB", "AGENT_FAB_RUN_ID", "LD_PRELOAD"]) {
      assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxEnv: ["FINE", name] })), (err: Error) => err.message.includes(`"${name}"`) && /sets? .*itself/.test(err.message), name);
    }
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "GLAB_TOKEN", "SSH_AUTH_SOCK"]) {
      assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxEnv: [name] })), (err: Error) => err.message.includes(`"${name}"`) && /stays on the host/.test(err.message), name);
    }
    assert.deepEqual(readBoardConfig(makeRepoWithConfig({ sandboxEnv: ["GIT_TRACE", "PATHS", "HTTPS_PROXY"] })).sandboxEnv, ["GIT_TRACE", "PATHS", "HTTPS_PROXY"]);
  });

  it("reads sandboxMemory and sandboxCpus, and refuses what is no amount", () => {
    const config = { sandboxMemory: "1.5g", sandboxCpus: 0.5 };
    assert.deepEqual(readBoardConfig(makeRepoWithConfig(config)), config);
    for (const sandboxMemory of ["2", "2 apples", "0g", "-1g", "", 2]) {
      assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxMemory } as never)), /sandboxMemory must be .*"2g"/, JSON.stringify(sandboxMemory));
    }
    for (const sandboxCpus of ["2", 0, -1, null]) {
      assert.throws(() => readBoardConfig(makeRepoWithConfig({ sandboxCpus } as never)), /sandboxCpus must be a number/, JSON.stringify(sandboxCpus));
    }
  });

  it("refuses a configuration that still has sandboxRead, naming .board/sandbox/setup.sh", () => {
    for (const value of [["~/.config/opencode"], []]) {
      const repo = makeRepo({ ".board/config.json": `${JSON.stringify({ sandboxRead: value })}\n` });
      const message = (err: Error) => /sandboxRead/.test(err.message) && /\.board\/sandbox\/setup\.sh/.test(err.message);
      assert.throws(() => readBoardConfig(repo), message, JSON.stringify(value));
      assert.throws(() => new RunManager({ repo }), message, JSON.stringify(value));
    }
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
    const root = tempDir("agent-fab-resolve-");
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
    const hostRoot = tempDir("agent-fab-sandbox-host-");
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
    const repo = makeRepoWithConfig({ sandboxEnv: ["PASSED_ON", "FAB_TEST_MISSING"] });
    const provider = createTestBox();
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
      const agentEnv = JSON.parse(readFileSync(join(provider.work(state.id), "agent-env.json"), "utf8")) as Record<string, string>;
      const commandEnv = Object.fromEntries(
        readFileSync(join(provider.work(state.id), "cmd-env.txt"), "utf8")
          .split("\n")
          .filter((l) => l.includes("="))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      );
      const home = provider.home(state.id);
      for (const env of [agentEnv, commandEnv]) {
        assert.equal(env.MADE_UP_HOST_KEY, undefined, "a made-up host key stays outside the sandbox");
        assert.equal(env.PASSED_ON, secret, "a named variable is passed on");
        assert.equal(env.AGENT_FAB_RUN_ID, state.id);
        assert.equal(env.AGENT_FAB, "1");
        assert.equal(env.HOME, home);
        assert.equal(env.TMPDIR, join(dirname(home), "tmp"));
        assert.ok(env.PATH);
      }
      assert.equal(agentEnv.PI_CODING_AGENT_DIR, piAgentDir(home));
      assert.equal(agentEnv.MADE_UP_HOST_KEY, undefined);
      // the missing sandboxEnv name is reported once in the run's log, without any value
      const logs = readFileSync(join(repo, ".board", "runs", `${state.id}.log.jsonl`), "utf8");
      const runFile = readFileSync(join(repo, ".board", "runs", `${state.id}.json`), "utf8");
      assert.equal(logs.match(/FAB_TEST_MISSING/g)?.length, 1, "reported once");
      assert.match(logs, /not set on the host/);
      assert.ok(!logs.includes(secret), "passed-on value not in the log");
      assert.ok(!runFile.includes(secret), "passed-on value not in the run file");
      assert.ok(!logs.includes("must-not-leak"));
      assert.ok(!runFile.includes("must-not-leak"));
      await m.discard(state.id);
    });
  });

  it("keeps the home in the run's box over a restart, and deletes it on discard and merge", { timeout: 30_000, skip: SKIP_IN_SANDBOX }, async () => {
    const repo = makeRepo();
    const provider = createTestBox();
    // first run: hanging, cancelled, then resumed by a new manager after a restart
    const first = manager({ repo, backends: [hangingBackend()], sandboxProvider: provider });
    const state = await first.createRun(workflowPath(repo), "Life", { task: "Life" });
    await waitFor(() => first.canSteer(state.id));
    const marker = join(provider.home(state.id), "marker");
    writeFileSync(marker, "kept\n");
    await first.cancel(state.id);
    await waitFor(() => state.status === "cancelled");
    first.flush();
    await first.shutdown();

    const second = manager({ repo, backends: [fakeBackend()], sandboxProvider: provider });
    second.loadPersisted();
    const resumed = second.get(state.id)!.state;
    await second.resume(state.id);
    await waitFor(() => resumed.status === "succeeded" || resumed.status === "failed");
    assert.equal(resumed.status, "succeeded", resumed.error);
    assert.equal(readFileSync(marker, "utf8"), "kept\n");
    await second.discard(state.id);
    assert.equal(existsSync(marker), false, "discard deletes the home");

    const merged = await second.createRun(workflowPath(repo), "Merged", { task: "Merged" });
    await waitFor(() => merged.status === "succeeded" || merged.status === "failed");
    assert.equal(merged.status, "succeeded", merged.error);
    assert.ok(existsSync(provider.home(merged.id)));
    await second.merge(merged.id);
    assert.equal(existsSync(provider.home(merged.id)), false, "merge deletes the home");
    assert.equal(existsSync(join(repo, ".board", "sandboxes")), false, "nothing of a home is kept in the repo");
  });

  it("removes a folder of a run with read-only folders and follows no link in it", { skip: SKIP_IN_SANDBOX }, () => {
    const outside = tempDir("agent-fab-remove-outside-");
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    const home = join(tempDir("agent-fab-remove-"), "home");
    mkdirSync(join(home, "cache", "nested"), { recursive: true });
    writeFileSync(join(home, "cache", "nested", "file"), "x\n");
    symlinkSync(outside, join(home, "cache", "lnk"), "dir");
    chmodSync(join(home, "cache", "nested"), 0o500);
    chmodSync(join(home, "cache"), 0o500);
    removeNoFollow(home);
    assert.equal(existsSync(home), false);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep\n", "the link was not followed");
  });
});

function fakePersonHome(): string {
  const root = tempDir("agent-fab-person-home-");
  mkdirSync(join(root, ".pi", "agent", "extensions"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent", "npm"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent", "sessions"), { recursive: true });
  writeFileSync(join(root, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model-pi" }));
  writeFileSync(join(root, ".pi", "agent", "settings.json.bak"), "{}\n");
  writeFileSync(join(root, ".pi", "agent", "notes.txt"), "unknown\n");
  mkdirSync(join(root, ".pi", "agent", ".git"), { recursive: true });
  writeFileSync(join(root, ".pi", "agent", ".git", "config"), "git\n");
  writeFileSync(join(root, ".pi", "agent", "auth.json"), JSON.stringify({ token: "pi-login" }));
  writeFileSync(join(root, ".pi", "agent", "extensions", "ext.ts"), "export default {};\n");
  writeFileSync(join(root, ".pi", "agent", "sessions", "old.jsonl"), "{}\n");
  mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
  writeFileSync(join(root, ".config", "opencode", "opencode.jsonc"), JSON.stringify({ model: "provider/model-oc", provider: { test: {} } }));
  writeFileSync(join(root, ".config", "opencode", "opencode.jsonc.bak"), "{}\n");
  writeFileSync(join(root, ".config", "opencode", "notes.txt"), "unknown\n");
  mkdirSync(join(root, ".config", "opencode", ".git"), { recursive: true });
  writeFileSync(join(root, ".config", "opencode", ".git", "config"), "git\n");
  writeFileSync(join(root, ".config", "opencode", "plugins", "plugin.js"), "export default {};\n");
  mkdirSync(join(root, ".local", "share", "opencode"), { recursive: true });
  writeFileSync(join(root, ".local", "share", "opencode", "auth.json"), JSON.stringify({ github: { oauth: "login" } }));
  return root;
}

describe("agent settings in a sandbox", () => {
  it("copies pi settings, login and subfolders, and leaves the rest of the person's folder out", async () => {
    const hostHome = fakePersonHome();
    const privateHome = tempDir("agent-fab-private-home-");
    const ctx = { home: privateHome, hostHome, hostEnv: { HOME: hostHome } };
    await preparePiHome(ctx);
    const dest = piAgentDir(privateHome);
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "settings.json"), "utf8")), { defaultProvider: "test", defaultModel: "model-pi" });
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "auth.json"), "utf8")), { token: "pi-login" });
    assert.equal(lstatSync(join(dest, "extensions")).isDirectory(), true, "a copy, no link");
    assert.equal(readFileSync(join(dest, "extensions", "ext.ts"), "utf8"), "export default {};\n");
    assert.equal(lstatSync(join(dest, "npm")).isDirectory(), true);
    assert.equal(existsSync(join(dest, "sessions")), false, "sessions of the person are left out");
    for (const name of ["settings.json.bak", "notes.txt", ".git"]) {
      assert.equal(existsSync(join(dest, name)), false, `${name} is not copied`);
    }
    assert.equal(piAgentSource(ctx), join(hostHome, ".pi", "agent"));
    assert.equal(piSessionsDir(privateHome), join(privateHome, "sessions"));
    // preparing again after a restart keeps sessions in the private home
    mkdirSync(piSessionsDir(privateHome), { recursive: true });
    writeFileSync(join(piSessionsDir(privateHome), "run.jsonl"), "{}\n");
    await preparePiHome(ctx);
    assert.equal(readFileSync(join(piSessionsDir(privateHome), "run.jsonl"), "utf8"), "{}\n");
  });

  it("gives opencode a writable copy of settings and subfolders without its login, even when the person's folder is read-only", async () => {
    const hostHome = fakePersonHome();
    const hostConfig = join(hostHome, ".config", "opencode");
    chmodSync(hostConfig, 0o555);
    const privateHome = tempDir("agent-fab-private-oc-");
    try {
      const ctx = { home: privateHome, hostHome, hostEnv: { HOME: hostHome } };
      await prepareOpencodeHome(ctx);
      const dest = join(privateHome, ".config", "opencode");
      assert.deepEqual(JSON.parse(readFileSync(join(dest, "opencode.jsonc"), "utf8")), { model: "provider/model-oc", provider: { test: {} } });
      assert.equal(lstatSync(join(dest, "plugins")).isDirectory(), true, "a copy, no link");
      assert.equal(readFileSync(join(dest, "plugins", "plugin.js"), "utf8"), "export default {};\n");
      assert.equal(existsSync(join(privateHome, ".local")), false, "the login stays on the host");
      for (const name of ["opencode.jsonc.bak", "notes.txt", ".git"]) {
        assert.equal(existsSync(join(dest, name)), false, `${name} is not copied`);
      }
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

  it("brings opencode's plugins: files of its folder and the installed packages; a path elsewhere stays out", async () => {
    const hostHome = fakePersonHome();
    const source = join(hostHome, ".config", "opencode");
    const cache = join(hostHome, ".cache", "opencode", "npm", "installed@latest");
    for (const [dir, text] of [["100", "old"], ["2000", "new"]] as const) {
      mkdirSync(join(cache, dir, "node_modules", "installed"), { recursive: true });
      writeFileSync(join(cache, dir, "node_modules", "installed", "index.js"), text);
    }
    mkdirSync(join(source, "mine"));
    writeFileSync(join(source, "mine", "own.js"), "export default {};\n");
    writeFileSync(join(hostHome, "elsewhere.js"), "export default {};\n");
    const plugin = ["installed", ["./mine/own.js", { a: 1 }], "~/elsewhere.js", "./gone.js", "file://%/no-path", "missing"];
    writeFileSync(join(source, "opencode.jsonc"), JSON.stringify({ plugin }));
    const home = tempDir("agent-fab-private-plugins-");
    const log: string[] = [];
    await prepareOpencodeHome({ home, hostHome, hostEnv: { HOME: hostHome } }, (line) => log.push(line));
    const dest = join(home, ".config", "opencode");
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "opencode.jsonc"), "utf8")).plugin, ["installed", ["./mine/own.js", { a: 1 }], "missing"]);
    assert.ok(existsSync(join(dest, "mine", "own.js")));
    assert.ok(preparedPaths(home).includes(join(".config", "opencode", "mine")), "a file deleted there later does not stay in the box");
    const copied = join(home, ".cache", "opencode", "npm", "installed@latest");
    assert.deepEqual(readdirSync(copied), ["2000"], "only the one opencode takes");
    assert.equal(readFileSync(join(copied, "2000", "node_modules", "installed", "index.js"), "utf8"), "new");
    assert.match(log.join("\n"), /elsewhere\.js stays out of the sandbox: it is not in the settings folder/);
    assert.match(log.join("\n"), /gone\.js stays out of the sandbox: it is not there/);
    assert.match(log.join("\n"), /missing is not installed on the host/);
  });

  it("brings the paths pi's settings name in its folder, bare or relative, and no program of the host", async () => {
    const hostHome = fakePersonHome();
    const source = join(hostHome, ".pi", "agent");
    mkdirSync(join(source, "more", "skill"), { recursive: true });
    writeFileSync(join(source, "more", "skill", "SKILL.md"), "# skill\n");
    mkdirSync(join(source, "more", "other-skill"), { recursive: true });
    writeFileSync(join(source, "more", "other-skill", "SKILL.md"), "# other\n");
    writeFileSync(join(source, "more", "ext.ts"), "export default {};\n");
    mkdirSync(join(source, "local-package"), { recursive: true });
    writeFileSync(join(source, "local-package", "index.js"), "export default {};\n");
    writeFileSync(join(source, "settings.json"), JSON.stringify({
      skills: ["./more/skill", "more/other-skill", "/opt/elsewhere"],
      extensions: ["more/ext.ts", "-builtin:something"],
      packages: ["npm:some", "local-package", "github.com/user/repo"],
      shellPath: "/opt/homebrew/bin/bash",
    }));
    const home = tempDir("agent-fab-private-resources-");
    const log: string[] = [];
    await preparePiHome({ home, hostHome, hostEnv: { HOME: hostHome } }, (line) => log.push(line));
    const dest = piAgentDir(home);
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "settings.json"), "utf8")), {
      skills: ["./more/skill", "./more/other-skill"],
      extensions: ["./more/ext.ts", "-builtin:something"],
      packages: ["npm:some", "./local-package", "github.com/user/repo"],
    });
    assert.ok(existsSync(join(dest, "more", "skill", "SKILL.md")));
    assert.ok(existsSync(join(dest, "more", "other-skill", "SKILL.md")));
    assert.ok(existsSync(join(dest, "more", "ext.ts")));
    assert.ok(existsSync(join(dest, "local-package", "index.js")));
    assert.match(log.join("\n"), /\/opt\/elsewhere stays out/);
    assert.match(log.join("\n"), /shellPath stays out/);

    // before version 2, pi took skill directories as skills.customDirectories
    mkdirSync(join(source, "old-skill"), { recursive: true });
    writeFileSync(join(source, "old-skill", "SKILL.md"), "# old\n");
    writeFileSync(join(source, "settings.json"), JSON.stringify({ skills: { enableSkillCommands: true, customDirectories: ["./old-skill"] } }));
    await preparePiHome({ home, hostHome, hostEnv: { HOME: hostHome } }, (line) => log.push(line));
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "settings.json"), "utf8")), { skills: { enableSkillCommands: true, customDirectories: ["./old-skill"] } });
    assert.ok(existsSync(join(dest, "old-skill", "SKILL.md")));
  });

  it("removes old copies in private settings folders whose names are in the host folder but not on the lists", async () => {
    const hostHome = tempDir("agent-fab-old-home-");
    const oc = join(hostHome, ".config", "opencode");
    const pi = join(hostHome, ".pi", "agent");
    mkdirSync(oc, { recursive: true });
    mkdirSync(pi, { recursive: true });
    const oldOcKey = "old-opencode-key-0123456789";
    const newOcKey = "new-opencode-key-0123456789";
    const oldPiKey = "old-pi-key-0123456789";
    const newPiKey = "new-pi-key-0123456789";
    writeFileSync(join(oc, "opencode.json"), JSON.stringify({ provider: { openai: { options: { apiKey: newOcKey } } } }));
    writeFileSync(join(oc, "opencode.json.bak"), JSON.stringify({ provider: { openai: { options: { apiKey: oldOcKey } } } }));
    writeFileSync(join(oc, "notes.txt"), "host notes\n");
    writeFileSync(join(pi, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "https://pi.example/v1", apiKey: newPiKey } } }));
    writeFileSync(join(pi, "models.json.bak"), JSON.stringify({ providers: { local: { baseUrl: "https://pi.example/v1", apiKey: oldPiKey } } }));
    writeFileSync(join(pi, "notes.txt"), "host notes\n");

    const home = tempDir("agent-fab-old-private-");
    const privateOc = join(home, ".config", "opencode");
    const privatePi = join(home, "pi-agent");
    mkdirSync(privateOc, { recursive: true });
    mkdirSync(join(privatePi, "sessions"), { recursive: true });
    writeFileSync(join(privateOc, "opencode.json"), JSON.stringify({ provider: { openai: { options: { apiKey: oldOcKey } } } }));
    writeFileSync(join(privateOc, "opencode.json.bak"), JSON.stringify({ provider: { openai: { options: { apiKey: oldOcKey } } } }));
    writeFileSync(join(privateOc, "notes.txt"), "old notes\n");
    writeFileSync(join(privateOc, "agent-created.txt"), "keep me\n");
    writeFileSync(join(privatePi, "models.json"), JSON.stringify({ providers: { local: { apiKey: oldPiKey } } }));
    writeFileSync(join(privatePi, "models.json.bak"), JSON.stringify({ providers: { local: { apiKey: oldPiKey } } }));
    writeFileSync(join(privatePi, "notes.txt"), "old notes\n");
    writeFileSync(join(privatePi, "agent-created.txt"), "keep me\n");
    writeFileSync(join(privatePi, "sessions", "old.jsonl"), "{}\n");
    const ctx = { home, hostHome, hostEnv: { HOME: hostHome } };
    await prepareOpencodeHome(ctx);
    await preparePiHome(ctx);
    assert.equal(existsSync(join(privateOc, "opencode.json.bak")), false, "an old backup copy in opencode's folder is removed");
    assert.equal(existsSync(join(privateOc, "notes.txt")), false, "an old unknown entry copy is removed");
    assert.equal(readFileSync(join(privateOc, "agent-created.txt"), "utf8"), "keep me\n", "what the agent created itself stays");
    assert.ok(readFileSync(join(privateOc, "opencode.json"), "utf8").includes(newOcKey));
    assert.equal(readFileSync(join(privateOc, "opencode.json"), "utf8").includes(oldOcKey), false);
    assert.equal(existsSync(join(privatePi, "models.json.bak")), false, "an old backup copy in pi's folder is removed");
    assert.equal(existsSync(join(privatePi, "notes.txt")), false, "an old unknown entry copy is removed");
    assert.equal(readFileSync(join(privatePi, "agent-created.txt"), "utf8"), "keep me\n", "what pi created itself stays");
    assert.equal(readFileSync(join(privatePi, "sessions", "old.jsonl"), "utf8"), "{}\n", "pi sessions stay");
    assert.ok(readFileSync(join(privatePi, "models.json"), "utf8").includes(newPiKey));
    assert.equal(readFileSync(join(privatePi, "models.json"), "utf8").includes(oldPiKey), false);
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
    const provider = createTestBox();
    try {
      await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
        const m = manager({ repo, backends: [createOpencodeBackend(fakeOpencode)], sandboxProvider: provider });
        const state = await m.createRun(workflowPath(repo), "OC", { task: "OC" });
        await waitFor(() => state.status === "succeeded" || state.status === "failed");
        assert.equal(state.status, "succeeded", state.error);
        const home = provider.home(state.id);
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
    const provider = createTestBox();
    try {
      await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
        const first = manager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandboxProvider: provider });
        const state = await first.createRun(workflowPath(repo, "thread"), "Thread", { task: "Thread" });
        await waitFor(() => state.status === "succeeded" || state.status === "failed");
        assert.equal(state.status, "succeeded", state.error);
        const home = provider.home(state.id);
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
        const calls = readdirSync(provider.work(state.id))
          .filter((f) => f.startsWith("pi-call-"))
          .map((f) => JSON.parse(readFileSync(join(provider.work(state.id), f), "utf8")) as { args: string[]; env: Record<string, string> });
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
    const fakeAgent = join(tempDir("agent-fab-fake-oc-session-"), "fake-acp.mjs");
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
    const home = tempDir("agent-fab-oc-session-home-");
    const tmpdir = tempDir("agent-fab-oc-session-tmp-");
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      await prepareOpencodeHome({ home });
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
        home,
        spawn(command, args, options: SandboxSpawnOptions = {}) {
          const env = sandboxEnvironment({ home, tmpdir, names: [], env: options.env, host: process.env });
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
      assert.ok(existsSync(join(home, ".local", "share", "opencode", "sessions.json")), "session stored in the home");

      // after a restart: same home, a new process resumes the session
      const second = await AcpSession.open(agent, { ...base, resume: token }, sandboxFor());
      assert.equal(second.resumed, true);
      await second.close();
    });
  });

  it("copies only Claude's CLAUDE.md and allowlisted settings in a sandbox, keeps Claude's own state, and names what was left out once without values", () => {
    const hostHome = tempDir("agent-fab-claude-home-");
    const sourceDir = join(hostHome, ".claude");
    mkdirSync(join(sourceDir, "plugins", "p"), { recursive: true });
    mkdirSync(join(sourceDir, "skills", "s"), { recursive: true });
    const claudeMd =
      "# My rules\n\nSee @notes.md and @~/.claude/shared.md.\nRead @Design\\ Docs/conventions.md.\n\n`@ignored.md`\n\n```text\n@fenced.md\n```\n\nUse the ` character.\n\nAlso @after-backtick.md\n\nLater ` again.\n";
    writeFileSync(join(sourceDir, "CLAUDE.md"), claudeMd);
    const settings = {
      permissions: { allow: ["Bash(ls *)"], deny: ["Bash(rm *)"], defaultMode: "plan" },
      model: "opus",
      language: "de",
      attribution: { commit: "me", pr: "" },
      outputStyle: "concise",
      alwaysThinkingEnabled: true,
      effortLevel: "high",
      fallbackModel: "sonnet",
      includeGitInstructions: false,
      autoCompactEnabled: true,
      env: { FIXTURE_SECRET: "secret-env-value-123456" },
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "secret-hook-command" }] }] },
      apiKeyHelper: "/opt/secret-api-key-helper",
      customHeadersHelper: "/opt/secret-header-helper",
      enabledPlugins: { "p@market": true },
      extraKnownMarketplaces: { market: { source: { source: "github", repo: "secret/repo" } } },
      statusLine: { type: "command", command: "secret-status-line" },
      autoMemoryDirectory: "/Users/me/secret-memory-folder",
      modelOverrides: { "claude-opus-4-6": "secret-bedrock-arn" },
      pluginConfigs: { p: { options: { secret: "plugin-secret-value" } } },
      futureSettingFromALaterVersion: "secret-future-value",
    };
    writeFileSync(join(sourceDir, "settings.json"), JSON.stringify(settings, null, 2));
    writeFileSync(join(sourceDir, ".credentials.json"), JSON.stringify({ token: "login-secret-value" }));
    writeFileSync(join(sourceDir, "history.jsonl"), "history-secret-value\n");
    writeFileSync(join(sourceDir, "settings.local.json"), "{}\n");
    writeFileSync(join(sourceDir, "plugins", "p", "plugin.json"), "plugin-secret-value\n");
    writeFileSync(join(sourceDir, "skills", "s", "SKILL.md"), "skill-secret-value\n");
    const before = readdirSync(sourceDir).sort();

    const privateHome = tempDir("agent-fab-claude-private-");
    mkdirSync(join(privateHome, ".claude", "projects", "p"), { recursive: true });
    writeFileSync(join(privateHome, ".claude", "projects", "p", "session.jsonl"), "claude session stays\n");
    writeFileSync(join(privateHome, ".claude", ".state"), "claude state stays\n");
    writeFileSync(join(privateHome, ".claude.json"), "claude home state stays\n");

    const logs: string[] = [];
    const ctx = { home: privateHome, hostHome, hostEnv: { HOME: hostHome, CLAUDE_CONFIG_DIR: undefined } };
    assert.equal(claudeConfigSource(ctx), join(hostHome, ".claude"));
    prepareClaudeHome(ctx, (line) => logs.push(line));

    const dest = join(privateHome, ".claude");
    assert.equal(readFileSync(join(dest, "CLAUDE.md"), "utf8"), claudeMd, "CLAUDE.md is copied as it is");
    assert.deepEqual(JSON.parse(readFileSync(join(dest, "settings.json"), "utf8")), {
      permissions: settings.permissions,
      model: settings.model,
      language: settings.language,
      attribution: settings.attribution,
      outputStyle: settings.outputStyle,
      alwaysThinkingEnabled: true,
      effortLevel: "high",
      fallbackModel: "sonnet",
      includeGitInstructions: false,
      autoCompactEnabled: true,
    });
    for (const name of ["settings.local.json", "plugins", "skills", ".credentials.json", "history.jsonl"]) {
      assert.equal(existsSync(join(dest, name)), false, `${name} is not copied`);
    }
    assert.equal(readFileSync(join(dest, "projects", "p", "session.jsonl"), "utf8"), "claude session stays\n");
    assert.equal(readFileSync(join(dest, ".state"), "utf8"), "claude state stays\n");
    assert.equal(readFileSync(join(privateHome, ".claude.json"), "utf8"), "claude home state stays\n");

    const copied = `${readFileSync(join(dest, "CLAUDE.md"), "utf8")}\n${readFileSync(join(dest, "settings.json"), "utf8")}`;
    for (const secret of ["secret-env-value-123456", "secret-hook-command", "secret-api-key-helper", "plugin-secret-value", "login-secret-value", "history-secret-value", "secret-future-value", "secret/repo"]) {
      assert.equal(copied.includes(secret), false, `the sandbox copy does not hold ${secret}`);
    }

    const log = logs.join("\n");
    for (const key of ["env", "hooks", "apiKeyHelper", "customHeadersHelper", "enabledPlugins", "extraKnownMarketplaces", "statusLine", "autoMemoryDirectory", "modelOverrides", "pluginConfigs", "futureSettingFromALaterVersion"]) {
      assert.equal(log.split(key).length - 1, 1, `the log names ${key} once`);
    }
    for (const secret of ["secret-env-value-123456", "secret-hook-command", "secret-api-key-helper", "secret-memory-folder", "secret-bedrock-arn", "plugin-secret-value", "secret-future-value"]) {
      assert.equal(log.includes(secret), false, `the log does not hold ${secret}`);
    }
    for (const imported of ["@notes.md", "@~/.claude/shared.md", "@Design Docs/conventions.md", "@after-backtick.md"]) {
      assert.equal(log.split(imported).length - 1, 1, `the log names ${imported} once`);
    }
    assert.equal(log.includes("@ignored.md"), false, "a code span is not an import");
    assert.equal(log.includes("@fenced.md"), false, "a fenced code block is not an import");
    assert.deepEqual(readdirSync(sourceDir).sort(), before, "the person's Claude folder is unchanged");
  });

  it("finds the @path imports of CLAUDE.md where Claude Code finds them", () => {
    const hostHome = tempDir("agent-fab-claude-imports-home-");
    mkdirSync(join(hostHome, ".claude"), { recursive: true });
    const privateHome = tempDir("agent-fab-claude-imports-private-");
    const imports = (text: string): string[] => {
      writeFileSync(join(hostHome, ".claude", "CLAUDE.md"), text);
      const logs: string[] = [];
      prepareClaudeHome({ home: privateHome, hostHome, hostEnv: { HOME: hostHome } }, (line) => logs.push(line));
      return logs.map((line) => line.slice(line.indexOf("@path file left out of the sandbox: ") + "@path file left out of the sandbox: ".length));
    };
    assert.deepEqual(imports("- ```\n  @x.md\n\n  @y.md\n  ```\n\nThen @real.md\n"), ["@real.md"], "a fence in a list item");
    assert.deepEqual(imports("> ~~~\n> @x.md\n> ~~~\n\n    @indented.md\n\n<!-- @comment.md -->\n"), [], "quoted fence, indented code and comment");
    assert.deepEqual(imports("(@paren.md) mail@example.com \\@escaped.md `` a ` @span.md ``\n"), [], "not after whitespace, or in code");
    assert.deepEqual(imports("- @item.md\n\n**@bold.md** and @anchor.md#part, again @item.md\n"), ["@item.md", "@bold.md", "@anchor.md"], "in lists and emphasis, without the anchor");
  });

  it("copies Claude's CLAUDE.md byte for byte", () => {
    const hostHome = tempDir("agent-fab-claude-bytes-home-");
    mkdirSync(join(hostHome, ".claude"), { recursive: true });
    const bytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    writeFileSync(join(hostHome, ".claude", "CLAUDE.md"), bytes);
    const privateHome = tempDir("agent-fab-claude-bytes-private-");
    prepareClaudeHome({ home: privateHome, hostHome, hostEnv: { HOME: hostHome } });
    assert.deepEqual(readFileSync(join(privateHome, ".claude", "CLAUDE.md")), bytes);
  });

  it("takes Claude's files from CLAUDE_CONFIG_DIR, skips missing or broken settings, and replaces only its two files without touching links or host files", async () => {
    const hostHome = tempDir("agent-fab-claude-config-dir-home-");
    const configDir = join(hostHome, "custom-claude");
    mkdirSync(join(configDir, "plugins"), { recursive: true });
    writeFileSync(join(configDir, "CLAUDE.md"), "from config dir @custom.md\n");
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ model: "haiku", env: { TOKEN: "config-secret-value" } }));
    writeFileSync(join(configDir, "plugins", "info"), "plugin\n");
    const logs: string[] = [];
    const ctx = { home: tempDir("agent-fab-claude-config-dir-private-"), hostHome, hostEnv: { HOME: hostHome, CLAUDE_CONFIG_DIR: configDir } };
    assert.equal(claudeConfigSource(ctx), configDir);
    prepareClaudeHome(ctx, (line) => logs.push(line));
    assert.equal(readFileSync(join(ctx.home, ".claude", "CLAUDE.md"), "utf8"), "from config dir @custom.md\n");
    assert.deepEqual(JSON.parse(readFileSync(join(ctx.home, ".claude", "settings.json"), "utf8")), { model: "haiku" });
    assert.equal(existsSync(join(ctx.home, ".claude", "plugins")), false);
    assert.match(logs.join("\n"), /@custom\.md/);

    // missing and broken settings stop nothing and the person's files do not change
    const missingConfig = join(hostHome, "missing-config");
    mkdirSync(missingConfig, { recursive: true });
    writeFileSync(join(missingConfig, "CLAUDE.md"), "missing settings still copies CLAUDE.md\n");
    const missingPrivate = tempDir("agent-fab-claude-missing-private-");
    prepareClaudeHome({ home: missingPrivate, hostHome, hostEnv: { HOME: hostHome, CLAUDE_CONFIG_DIR: missingConfig } });
    assert.equal(readFileSync(join(missingPrivate, ".claude", "CLAUDE.md"), "utf8"), "missing settings still copies CLAUDE.md\n");
    assert.equal(existsSync(join(missingPrivate, ".claude", "settings.json")), false);

    const brokenConfig = join(hostHome, "broken-config");
    mkdirSync(brokenConfig, { recursive: true });
    const brokenText = "{ not valid json with config-secret-value\n";
    writeFileSync(join(brokenConfig, "CLAUDE.md"), "broken settings still copies CLAUDE.md\n");
    writeFileSync(join(brokenConfig, "settings.json"), brokenText);
    const brokenPrivate = tempDir("agent-fab-claude-broken-private-");
    mkdirSync(join(brokenPrivate, ".claude"), { recursive: true });
    writeFileSync(join(brokenPrivate, ".claude", "settings.json"), '{"old":"stale"}\n');
    writeFileSync(join(brokenPrivate, ".claude", "session.jsonl"), "session stays\n");
    prepareClaudeHome({ home: brokenPrivate, hostHome, hostEnv: { HOME: hostHome, CLAUDE_CONFIG_DIR: brokenConfig } });
    assert.equal(readFileSync(join(brokenPrivate, ".claude", "CLAUDE.md"), "utf8"), "broken settings still copies CLAUDE.md\n");
    assert.equal(existsSync(join(brokenPrivate, ".claude", "settings.json")), false, "a broken settings.json leaves no stale or invalid copy");
    assert.equal(readFileSync(join(brokenPrivate, ".claude", "session.jsonl"), "utf8"), "session stays\n");
    assert.equal(readFileSync(join(brokenConfig, "settings.json"), "utf8"), brokenText, "the person's broken file is unchanged");

    // a link left by the run is replaced without writing through it, and existing Claude state stays
    const safeHost = tempDir("agent-fab-claude-link-host-");
    writeFileSync(join(safeHost, "CLAUDE.md"), "host claude md\n");
    const safePrivate = tempDir("agent-fab-claude-link-private-");
    mkdirSync(join(safePrivate, ".claude"), { recursive: true });
    symlinkSync(join(safeHost, "CLAUDE.md"), join(safePrivate, ".claude", "CLAUDE.md"));
    writeFileSync(join(safePrivate, ".claude", "kept.txt"), "kept\n");
    prepareClaudeHome({ home: safePrivate, hostHome, hostEnv: { HOME: hostHome, CLAUDE_CONFIG_DIR: configDir } });
    assert.equal(lstatSync(join(safePrivate, ".claude", "CLAUDE.md")).isSymbolicLink(), false);
    assert.equal(readFileSync(join(safePrivate, ".claude", "CLAUDE.md"), "utf8"), "from config dir @custom.md\n");
    assert.equal(readFileSync(join(safeHost, "CLAUDE.md"), "utf8"), "host claude md\n", "nothing is written through the link");
    assert.equal(readFileSync(join(safePrivate, ".claude", "kept.txt"), "utf8"), "kept\n");

    // createClaudeBackend wires prepareSandbox to this preparation
    const backendHome = tempDir("agent-fab-claude-backend-");
    await withEnv({ HOME: hostHome, CLAUDE_CONFIG_DIR: configDir }, async () => {
      await createClaudeBackend().prepareSandbox?.(backendHome, () => {});
      assert.equal(readFileSync(join(backendHome, ".claude", "CLAUDE.md"), "utf8"), "from config dir @custom.md\n");
      assert.deepEqual(JSON.parse(readFileSync(join(backendHome, ".claude", "settings.json"), "utf8")), { model: "haiku" });
    });
  });

  it("puts what Claude's preparation leaves out in the run's log once, without values, also when the sandbox opens again", async () => {
    const hostHome = tempDir("agent-fab-claude-run-log-home-");
    mkdirSync(join(hostHome, ".claude"), { recursive: true });
    const claudeMdPath = join(hostHome, ".claude", "CLAUDE.md");
    const settingsPath = join(hostHome, ".claude", "settings.json");
    writeFileSync(claudeMdPath, "See @missing.md\n");
    writeFileSync(settingsPath, JSON.stringify({ model: "opus", env: { SECRET: "run-log-secret-value" }, hooks: { Stop: "run-log-hook-value" } }));
    const repo = makeRepo();
    const provider = createTestBox();
    const backend: AgentBackend = {
      ...fakeBackend(),
      prepareSandbox: (home, log) => prepareClaudeHome({ home }, log),
    };
    const isOver = (status: string) => status === "succeeded" || status === "failed";
    await withEnv({ HOME: hostHome, CLAUDE_CONFIG_DIR: undefined }, async () => {
      const m = manager({ repo, backends: [backend], sandboxProvider: provider });
      const state = await m.createRun(workflowPath(repo), "Claude log", { task: "Claude log" });
      await waitFor(() => isOver(state.status));
      assert.equal(state.status, "succeeded", state.error);
      writeFileSync(claudeMdPath, "See @missing.md and @fresh.md\n");
      writeFileSync(settingsPath, JSON.stringify({ model: "opus", env: { SECRET: "run-log-secret-value" }, hooks: { Stop: "run-log-hook-value" }, statusLine: "run-log-status-value" }));
      await m.returnRun(state.id, "once more");
      await waitFor(() => isOver(state.status) && m.get(state.id)!.log.some((entry) => entry.text.includes("@fresh.md")));
      assert.equal(state.status, "succeeded", state.error);
      m.flush();
      const logs = readFileSync(join(repo, ".board", "runs", `${state.id}.log.jsonl`), "utf8");
      for (const name of ["env", "hooks", "@missing.md", "statusLine", "@fresh.md"]) {
        assert.equal(logs.split(name).length - 1, 1, `the run's log names ${name} once`);
      }
      for (const value of ["run-log-secret-value", "run-log-hook-value", "run-log-status-value"]) {
        assert.equal(logs.includes(value), false, "the run's log does not name a value");
      }
      await m.discard(state.id);
    });
  });

  it("leaves Claude's settings, and with them its keys, out of a run that does not use Claude", async () => {
    const repo = makeRepo();
    const prepared: string[] = [];
    const backend = (id: string): AgentBackend => ({ ...fakeBackend(), id, prepareSandbox: () => void prepared.push(id) });
    const m = manager({ repo, backends: [backend("fake"), backend("claude")], sandboxProvider: createTestBox() });
    const state = await m.createRun(workflowPath(repo), "No Claude", { task: "No Claude" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await m.commitPending(state.id, "a sandbox for git");
    assert.deepEqual(prepared, ["fake"]);
    await m.discard(state.id);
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

  it("prepares settings, links and sessions without writing or deleting through them", { skip: SKIP_IN_SANDBOX }, async () => {
    const hostHome = fakePersonHome();
    const home = tempDir("agent-fab-tamper-home-");
    const outside = tempDir("agent-fab-outside-");
    sentinelOutside(outside);
    const before = snapshot(outside);
    const ctx = { home, hostHome, hostEnv: { HOME: hostHome } };
    const hostOpenCode = readFileSync(join(hostHome, ".config", "opencode", "opencode.jsonc"), "utf8");
    const hostPi = readFileSync(join(hostHome, ".pi", "agent", "settings.json"), "utf8");

    // .config is a link to the outside folder
    linkTo(join(home, ".config"), outside);
    await prepareOpencodeHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(home, ".config")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(home, ".config")).isDirectory(), true);
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "utf8")), JSON.parse(hostOpenCode));

    // .config/opencode is a link to the outside plugins/settings folder
    linkTo(join(home, ".config", "opencode"), join(outside, "opencode"));
    await prepareOpencodeHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(home, ".config", "opencode")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(home, ".config", "opencode")).isDirectory(), true);
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "utf8")), JSON.parse(hostOpenCode));
    assert.deepEqual(readdirSync(join(home, ".config", "opencode", "plugins")), ["plugin.js"]);

    // pi-agent is a link to the outside folder
    linkTo(join(home, "pi-agent"), join(outside, "pi-agent"));
    await preparePiHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(home, "pi-agent")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(home, "pi-agent")).isDirectory(), true);
    assert.deepEqual(JSON.parse(readFileSync(join(home, "pi-agent", "settings.json"), "utf8")), JSON.parse(hostPi));
    assert.deepEqual(readdirSync(join(home, "pi-agent", "extensions")), ["ext.ts"]);

    // sessions is a link to the outside folder
    linkTo(join(home, "sessions"), join(outside, "sessions"));
    await preparePiHome(ctx);
    assert.deepEqual(snapshot(outside), before);
    assert.equal(lstatSync(join(home, "sessions")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(home, "sessions")).isDirectory(), true);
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
    const provider = createTestBox();
    // the settings of both agents, though only pi works in the run
    const pi = createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi });
    const backend: AgentBackend = { ...pi, prepareSandbox: async (home) => {
      for (const prepare of [preparePiHome, prepareOpencodeHome]) await prepare({ home });
    } };
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const first = manager({ repo, backends: [backend], sandboxProvider: provider });
      const state = await first.createRun(workflowPath(repo, "thread"), "Tamper", { task: "Tamper" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
      assert.equal(state.status, "succeeded", state.error);
      const home = provider.home(state.id);
      first.flush();
      await first.shutdown();

      // the run replaces its settings and session directories by links to a folder outside
      const outside = tempDir("agent-fab-tamper-outside-");
      sentinelOutside(outside);
      const before = snapshot(outside);
      linkTo(join(home, ".config"), outside);
      linkTo(join(home, "pi-agent"), join(outside, "pi-agent"));
      linkTo(join(home, "sessions"), join(outside, "sessions"));
      const hostOpenCode = readFileSync(join(hostHome, ".config", "opencode", "opencode.jsonc"), "utf8");

      const second = manager({ repo, backends: [backend], sandboxProvider: provider });
      second.loadPersisted();
      await second.return(state.id, "again");
      const persisted = second.get(state.id)!;
      await waitFor(() => persisted.state.status === "succeeded" || persisted.state.status === "failed");
      assert.equal(persisted.state.status, "succeeded", persisted.state.error);
      assert.deepEqual(snapshot(outside), before, "the host wrote nothing through the run's links");
      assert.equal(lstatSync(join(home, ".config")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(home, "pi-agent")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(home, "sessions")).isSymbolicLink(), false);
      assert.deepEqual(JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "utf8")), JSON.parse(hostOpenCode));
      const seen = readdirSync(provider.work(state.id))
        .filter((f) => f.startsWith("pi-seen-"))
        .map((f) => JSON.parse(readFileSync(join(provider.work(state.id), f), "utf8")) as { settings: { defaultModel: string }; agentDir: string; sessionDir: string; sessionFile: string });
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
