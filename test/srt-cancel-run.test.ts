// srt cancelling and shutting down a run: both end pi and its SIGTERM-ignoring reparented
// descendants, and diff after cancel opens a fresh sandbox.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import {
  assertKillWaitedForGrace,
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
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt cancelling and shutting down a run", () => {
  it("cancelling and shutting down a run end pi and its SIGTERM-ignoring descendants", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-cancel-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const fakePi = join(root, "fake-pi-hang.mjs");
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
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let spawned = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: "done" };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  else if (cmd.type === "prompt" && !spawned) {
    spawned = true;
    const grandchild = 'const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync("descendant.pid.term", String(Date.now())); }); fs.writeFileSync("descendant.pid", String(process.pid)); setInterval(() => {}, 1000);';
    const intermediate = 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); spawn(process.execPath, ["-e", ' + JSON.stringify(grandchild) + '], { stdio: "ignore", detached: true }).unref(); fs.writeFileSync("intermediate.pid", String(process.pid)); setTimeout(() => process.exit(0), 50);';
    spawn(process.execPath, ["-e", intermediate], { stdio: "ignore", detached: true }).unref();
  }
  send({ type: "response", id: cmd.id, success: true, data });
  // never agent_settled: only stopping the process group ends the stage
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const makeRepo = (name: string): string => {
      const repo = join(root, name);
      mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
      git(root, "init", "-q", "-b", "main", repo);
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      writeFileSync(join(repo, "README.md"), "# app\n");
      writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");
      return repo;
    };
    const startRun = async (repo: string) => {
      const m = createManager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await m.createRun(info.path, "Hang", { task: "Hang" });
      const { grandchildPid, intermediatePid } = await waitForDoubleFork(join(state.worktree, "descendant.pid"), join(state.worktree, "intermediate.pid"), 20_000);
      assert.equal(processAlive(intermediatePid), false, "intermediate exited");
      return { m, state, pid: grandchildPid };
    };
    await withEnv({ HOME: personHome }, async () => {
      // cancel: cancel returns only after pi and its reparented descendant are gone
      const cancelledRepo = makeRepo("cancel");
      const a = await startRun(cancelledRepo);
      const cancelStarted = Date.now();
      await a.m.cancel(a.state.id);
      assertKillWaitedForGrace(cancelStarted, "cancel");
      assert.equal(existsSync(join(a.state.worktree, termFileOf("descendant.pid"))), true, "the descendant got SIGTERM first");
      assert.equal(processAlive(a.pid), false, "cancel ended the reparented descendant before returning");
      await waitFor(() => a.state.status === "cancelled");
      // after a cancel the stopped sandbox is not used again: diff and its commit open a fresh one
      writeFileSync(join(a.state.worktree, "README.md"), "# changed after cancel\n");
      const diff = await a.m.diff(a.state.id);
      assert.match(diff, /changed after cancel/, "diff after cancel works in a fresh sandbox");
      await a.m.discard(a.state.id);

      // shutdown: the daemon waits for the whole sandbox process tree too
      const shutdownRepo = makeRepo("shutdown");
      const b = await startRun(shutdownRepo);
      const shutdownStarted = Date.now();
      await b.m.shutdown();
      assertKillWaitedForGrace(shutdownStarted, "shutdown");
      assert.equal(existsSync(join(b.state.worktree, termFileOf("descendant.pid"))), true, "the descendant got SIGTERM first");
      assert.equal(processAlive(b.pid), false, "shutdown ended the reparented descendant before returning");
      assert.equal(b.m.get(b.state.id)!.state.status, "interrupted");
    });
  });
});

after(cleanupSrtTests);
