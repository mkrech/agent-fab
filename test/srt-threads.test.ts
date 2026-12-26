// srt threads: closing one session keeps an open thread session working.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  cleanupSrtTests,
  createManager,
  git,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
} from "./srt-helpers.ts";

describe("srt thread sessions", () => {
  it("closing one session keeps an open thread session working", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-thread-session-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const fakePi = join(root, "fake-pi-threads.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session-" + process.pid + ".jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: "done" };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 1 }, cost: 0 };
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") {
    const text = String(cmd.message ?? "");
    const task = /## Task: ([^\\n]+)/.exec(text)?.[1] ?? "";
    appendFileSync(join(process.cwd(), "pi-calls.jsonl"), JSON.stringify({ pid: process.pid, task }) + "\\n");
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
  }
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
    writeFileSync(
      join(repo, ".board", "workflows", "threads.dot"),
      `digraph Threads {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="implement", thread_id="impl", fidelity="full"]
  review [prompt="review"]
  fix [prompt="fix", thread_id="impl", fidelity="full"]
  start -> implement -> review -> fix -> exit
}`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    await withEnv({ HOME: personHome }, async () => {
      const m = createManager({ repo, piCommand: fakePi, sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Threads")!;
      const state = await m.createRun(info.path, "Threads", { task: "Threads" });
      await waitFor(() => state.status !== "running", 30_000);
      assert.equal(state.status, "succeeded", state.error);
      const calls = readFileSync(join(state.worktree, "pi-calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number; task: string });
      assert.deepEqual(calls.map((c) => c.task), ["implement", "review", "fix"]);
      assert.equal(calls[1]!.pid !== calls[0]!.pid, true, "review runs in a session of its own");
      assert.equal(calls[2]!.pid, calls[0]!.pid, "closing the review session kept the open thread session working");
      await m.discard(state.id);
    });
  });
});

after(cleanupSrtTests);
