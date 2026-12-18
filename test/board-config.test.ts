// The repo's .board/config.json: its agent, and the order --agent > AGENT_FAB_AGENT > config > pi.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { agentMismatch, chooseAgent, readBoardConfig, writeBoardConfig } from "../src/board/config.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-config-")));
after(() => rmSync(root, { recursive: true, force: true }));
const BIN = resolve(import.meta.dirname, "../bin/agent-fab.ts");

function repoWith(name: string, config?: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, ".board"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  if (config !== undefined) writeFileSync(join(repo, ".board", "config.json"), config);
  return repo;
}

describe(".board/config.json", () => {
  it("reads the agent, and nothing without a file", () => {
    assert.deepEqual(readBoardConfig(repoWith("none")), {});
    assert.deepEqual(readBoardConfig(repoWith("oc", '{ "agent": " opencode " }')), { agent: "opencode" });
    assert.deepEqual(readBoardConfig(repoWith("other", '{ "something": 1 }')), {});
    assert.deepEqual(readBoardConfig(repoWith("light", '{ "agent": "pi", "zebra": false }')), { agent: "pi", zebra: false });
    const written = repoWith("written");
    writeBoardConfig(written, { agent: "opencode" });
    assert.deepEqual(readBoardConfig(written), { agent: "opencode" });
  });

  it("names the file when it is not valid", () => {
    assert.throws(() => readBoardConfig(repoWith("json", "{ agent: opencode }")), /config\.json is not valid JSON/);
    assert.throws(() => readBoardConfig(repoWith("array", '["opencode"]')), /must hold a JSON object/);
    assert.throws(() => readBoardConfig(repoWith("number", '{ "agent": 3 }')), /agent must be the name of an agent/);
    assert.throws(() => readBoardConfig(repoWith("empty", '{ "agent": "" }')), /agent must be the name of an agent/);
    assert.throws(() => readBoardConfig(repoWith("zebra", '{ "zebra": "no" }')), /zebra must be true or false/);
  });

  it("comes after --agent and AGENT_FAB_AGENT, before pi", () => {
    const config = { agent: "opencode" };
    assert.deepEqual(chooseAgent("pi", "opencode", config), { agent: "pi", from: "--agent" });
    assert.deepEqual(chooseAgent(undefined, "pi", config), { agent: "pi", from: "AGENT_FAB_AGENT" });
    assert.deepEqual(chooseAgent(undefined, undefined, config), { agent: "opencode", from: ".board/config.json" });
    assert.deepEqual(chooseAgent(undefined, undefined, {}), { from: "default" });
  });

  it("the board warns when the running daemon keeps another agent", () => {
    assert.equal(agentMismatch("pi", "pi", "default"), undefined);
    assert.equal(agentMismatch(undefined, "opencode", ".board/config.json"), undefined, "a daemon before 0.9.0 does not tell");
    assert.equal(
      agentMismatch("pi", "opencode", ".board/config.json"),
      "The daemon runs with agent pi, not opencode (from .board/config.json): it keeps the agent it started with. agent-fab stop once no run is active, then agent-fab.",
    );
    assert.match(agentMismatch("opencode", "pi", "default")!, /not pi \(the default\)/);
  });

  it("the command refuses an unknown agent from any source, and a broken config.json", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_FAB_SOCKET_DIR: join(root, "sockets") };
    delete env.AGENT_FAB_AGENT;
    delete env.PI_FAB_AGENT;
    const unknown = repoWith("unknown", '{ "agent": "nope" }');
    const r = spawnSync(process.execPath, [BIN, "serve", unknown], { encoding: "utf8", env });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /Unknown agent "nope" from \.board\/config\.json \(available: pi, opencode\)/);

    const broken = repoWith("broken", "{");
    const b = spawnSync(process.execPath, [BIN, "serve", broken], { encoding: "utf8", env });
    assert.equal(b.status, 2);
    assert.match(b.stderr, /config\.json is not valid JSON/);

    // status does not read it
    const s = spawnSync(process.execPath, [BIN, "status", broken], { encoding: "utf8", env });
    assert.doesNotMatch(s.stderr, /config\.json/);

    const flag = spawnSync(process.execPath, [BIN, "serve", unknown, "--agent", "nope2"], { encoding: "utf8", env });
    assert.match(flag.stderr, /Unknown agent "nope2" from --agent/);
    const fromEnv = spawnSync(process.execPath, [BIN, "serve", unknown], { encoding: "utf8", env: { ...env, AGENT_FAB_AGENT: "nope3" } });
    assert.match(fromEnv.stderr, /Unknown agent "nope3" from AGENT_FAB_AGENT/);
  });

  it("the daemon runs the config's agent, and AGENT_FAB_AGENT beats it", { timeout: 60_000 }, async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_FAB_SOCKET_DIR: join(root, "sockets2"), AGENT_FAB_IDLE_MINUTES: "0" };
    delete env.AGENT_FAB_AGENT;
    delete env.PI_FAB_AGENT;
    const repo = repoWith("daemon", '{ "agent": "opencode" }');
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const statusWith = async (extra: NodeJS.ProcessEnv): Promise<string> => {
      const daemon = spawn(process.execPath, [BIN, "serve", repo], { env: { ...env, ...extra }, stdio: "ignore" });
      try {
        const start = Date.now();
        for (;;) {
          const s = spawnSync(process.execPath, [BIN, "status", repo], { encoding: "utf8", env });
          if (s.status === 0) return s.stdout;
          if (Date.now() - start > 20_000) throw new Error(`no daemon: ${s.stdout}${s.stderr}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      } finally {
        spawnSync(process.execPath, [BIN, "stop", repo], { encoding: "utf8", env });
        if (daemon.exitCode === null) await new Promise((r) => daemon.once("exit", r));
      }
    };
    assert.match(await statusWith({}), /daemon for .*, agent opencode\n/);
    assert.match(await statusWith({ AGENT_FAB_AGENT: "pi" }), /daemon for .*, agent pi\n/);
  });
});
