// srt cancel and shutdown wait for a session close with a detached SIGTERM-ignoring child.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createPiBackend } from "../src/exec/pi-backend.ts";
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
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt cancelling and shutting down during session close", () => {
  it("cancel and shutdown wait for a session close with a detached SIGTERM-ignoring child", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-closing-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const fakePi = join(root, "fake-pi-close.mjs");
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
writeFileSync("close-pi.pid", String(process.pid));
process.on("SIGTERM", () => {
  writeFileSync("close-started", "1");
  process.exit(0);
});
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
    spawn(process.execPath, ["-e", 'const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync("close-child.pid.term", String(Date.now())); }); fs.writeFileSync("close-child.pid", String(process.pid)); setInterval(() => {}, 1000);'], { stdio: "ignore", detached: true });
  }
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") {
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
      const state = await m.createRun(info.path, "Close", { task: "Close" });
      const childPidFile = join(state.worktree, "close-child.pid");
      const closeStarted = join(state.worktree, "close-started");
      await waitFor(() => existsSync(childPidFile) && existsSync(closeStarted), 30_000);
      return {
        m,
        state,
        piPid: Number(readFileSync(join(state.worktree, "close-pi.pid"), "utf8")),
        childPid: Number(readFileSync(childPidFile, "utf8")),
      };
    };
    await withEnv({ HOME: personHome }, async () => {
      const a = await startRun(makeRepo("cancel"));
      await a.m.cancel(a.state.id);
      const aTerm = join(a.state.worktree, termFileOf("close-child.pid"));
      assert.equal(existsSync(aTerm), true, "the detached child got SIGTERM first");
      assertKillWaitedAfterSigterm(aTerm, "cancel during session close");
      assert.equal(processAlive(a.piPid), false, "cancel ended pi before returning");
      assert.equal(processAlive(a.childPid), false, "cancel waited for the closing session's detached child");
      await a.m.discard(a.state.id);

      const b = await startRun(makeRepo("shutdown"));
      await b.m.shutdown();
      const bTerm = join(b.state.worktree, termFileOf("close-child.pid"));
      assert.equal(existsSync(bTerm), true, "the detached child got SIGTERM before shutdown resolved");
      assertKillWaitedAfterSigterm(bTerm, "shutdown during session close");
      assert.equal(processAlive(b.piPid), false, "shutdown ended pi before returning");
      assert.equal(processAlive(b.childPid), false, "shutdown waited for the closing session's detached child");
    });
  });
});

after(cleanupSrtTests);
