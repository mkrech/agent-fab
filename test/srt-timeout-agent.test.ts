// srt agent timeout: the timeout ends pi and a reparented detached grandchild before the stage ends,
// and shutdown also ends them while a timeout close is pending.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  assertKillWaitedAfterSigterm,
  cleanupSrtTests,
  createManager,
  git,
  processAlive,
  srtReady,
  tempDir,
  termFileOf,
  waitFor,
  waitForDoubleFork,
  withEnv,
} from "./srt-helpers.ts";

describe("srt agent timeout", () => {
  it("an agent timeout ends pi and a reparented detached grandchild before the stage ends, and shutdown also ends them", { timeout: 90_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-agent-timeout-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const grandchildScript = `const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync("timeout-grandchild.pid.term", String(Date.now())); }); fs.writeFileSync("timeout-grandchild.pid", String(process.pid)); setInterval(() => {}, 1000);`;
    const intermediateScript = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore", detached: true }).unref(); fs.writeFileSync("timeout-intermediate.pid", String(process.pid)); setTimeout(() => process.exit(0), 50);`;
    const fakePi = join(root, "fake-pi-timeout.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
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
writeFileSync("timeout-pi.pid", String(process.pid));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let spawned = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "get_state") {
    send({ type: "response", id: cmd.id, success: true, data: { sessionFile, model: { provider: "fake", id: "fake-model" } } });
    return;
  }
  if (cmd.type === "get_last_assistant_text") {
    send({ type: "response", id: cmd.id, success: true, data: { text: "done" } });
    return;
  }
  if (cmd.type === "get_session_stats") {
    send({ type: "response", id: cmd.id, success: true, data: { tokens: { total: 0 }, cost: 0 } });
    return;
  }
  if (cmd.type === "prompt" && !spawned) {
    spawned = true;
    spawn(process.execPath, ["-e", ${JSON.stringify(intermediateScript)}], { stdio: "ignore", detached: true }).unref();
  }
  // ignore prompt and abort: the timeout has to stop the whole process tree
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const timeoutWorkflow = `digraph Timeout {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [prompt="work", timeout="100ms"]
  start -> work -> exit
}`;
    const makeRepo = (name: string): string => {
      const repo = join(root, name);
      mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
      git(root, "init", "-q", "-b", "main", repo);
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      writeFileSync(join(repo, "README.md"), "# app\n");
      writeFileSync(join(repo, ".board", "workflows", "timeout.dot"), timeoutWorkflow);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");
      return repo;
    };
    const startRun = async (repo: string) => {
      const m = createManager({ repo, piCommand: fakePi, sandbox: "srt", abortGraceMs: 100 });
      const info = m.listWorkflows().find((w) => w.name === "Timeout")!;
      const state = await m.createRun(info.path, "Timeout", { task: "Timeout" });
      const { grandchildPid, intermediatePid } = await waitForDoubleFork(join(state.worktree, "timeout-grandchild.pid"), join(state.worktree, "timeout-intermediate.pid"), 20_000);
      assert.equal(processAlive(intermediatePid), false, "the intermediate parent exited");
      return { m, state, grandchildPid, piPid: Number(readFileSync(join(state.worktree, "timeout-pi.pid"), "utf8")) };
    };
    await withEnv({ HOME: personHome }, async () => {
      // the timeout stage and run end only after the process tree is gone
      const a = await startRun(makeRepo("timeout-done"));
      await waitFor(() => a.state.status !== "running", 25_000);
      assert.equal(a.state.history.find((stage) => stage.nodeId === "work")?.summary, "Timeout");
      assert.equal(processAlive(a.piPid), false, "timeout ended pi before the run finished");
      assert.equal(processAlive(a.grandchildPid), false, "timeout ended the reparented detached grandchild before the run finished");
      const aTerm = join(a.state.worktree, termFileOf("timeout-grandchild.pid"));
      assert.equal(existsSync(aTerm), true, "the grandchild got SIGTERM first");
      assertKillWaitedAfterSigterm(aTerm, "the agent timeout");
      await a.m.shutdown();
      assert.equal(processAlive(a.grandchildPid), false, "still gone after daemon shutdown");

      // daemon shutdown while the timeout close is pending also waits for the process tree
      const b = await startRun(makeRepo("timeout-shutdown"));
      await waitFor(() => (b.m.get(b.state.id)?.log ?? []).some((entry) => /timeout after/.test(entry.text)), 15_000);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await b.m.shutdown();
      assert.equal(processAlive(b.piPid), false, "shutdown ended pi while a timeout close was pending");
      assert.equal(processAlive(b.grandchildPid), false, "shutdown ended the reparented detached grandchild while a timeout close was pending");
      const bTerm = join(b.state.worktree, termFileOf("timeout-grandchild.pid"));
      assert.equal(existsSync(bTerm), true, "the grandchild got SIGTERM before shutdown resolved");
      assertKillWaitedAfterSigterm(bTerm, "shutdown while the agent timeout close was pending");
    });
  });
});

after(cleanupSrtTests);
