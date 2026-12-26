// srt cancelling a run with a detached tool whose emptied environment hides its marker, ended
// through the process tree.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import {
  cleanupSrtTests,
  createManager,
  git,
  processAlive,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt cancelling a run with a hidden detached tool", () => {
  it("cancelling a run ends a detached tool whose emptied environment hides its marker, through the process tree", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-tree-cancel-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const fakePi = join(root, "fake-pi-hidden-tool.mjs");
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
    const child = spawn("/usr/bin/env", ["-i", "/bin/sleep", "60"], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync("hidden-tool.pid", String(child.pid));
  }
  send({ type: "response", id: cmd.id, success: true, data });
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    let toolPid: number | undefined;
    await withEnv({ HOME: personHome }, async () => {
      const m = createManager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandbox: "srt" });
      try {
        const info = m.listWorkflows().find((w) => w.name === "Mini")!;
        const state = await m.createRun(info.path, "HiddenTool", { task: "HiddenTool" });
        const pidFile = join(state.worktree, "hidden-tool.pid");
        await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 20_000);
        toolPid = Number(readFileSync(pidFile, "utf8"));
        assert.equal(processAlive(toolPid), true, "the agent started the detached tool inside the sandbox");
        await m.cancel(state.id);
        assert.equal(processAlive(toolPid), false, "cancel ended the detached tool through the process tree");
        assert.equal(state.status, "cancelled");
        await m.discard(state.id);
      } finally {
        if (toolPid !== undefined) {
          try {
            process.kill(toolPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        await m.shutdown().catch(() => {});
      }
    });
  });
});

after(cleanupSrtTests);
