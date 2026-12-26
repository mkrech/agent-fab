// srt cancelling a command stage: cancel returns while a hidden env-emptied survivor keeps stdout
// and stderr open.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  cleanupSrtTests,
  createManager,
  git,
  processAlive,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
  within,
} from "./srt-helpers.ts";

describe("srt cancelling a command stage", () => {
  it("cancelling a command stage returns while a hidden env-emptied survivor keeps stdout and stderr", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-hidden-cancel-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(
      join(repo, "hidden.js"),
      `const { spawn } = require("node:child_process");\nspawn("/bin/sh", ["-c", "echo $$ > hidden-cancel.pid; exec /bin/sleep 20"], { detached: true, env: {}, stdio: ["ignore", 1, 2] }).unref();\nprocess.exit(0);\n`,
    );
    writeFileSync(
      join(repo, ".board", "workflows", "hidden.dot"),
      `digraph Hidden {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [script="node hidden.js"]
  start -> work -> exit
}`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    let hiddenPid: number | undefined;
    await withEnv({ HOME: personHome }, async () => {
      const m = createManager({ repo, sandbox: "srt" });
      try {
        const info = m.listWorkflows().find((w) => w.name === "Hidden")!;
        const state = await m.createRun(info.path, "Hidden", { task: "Hidden" });
        const pidFile = join(state.worktree, "hidden-cancel.pid");
        await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 15_000);
        hiddenPid = Number(readFileSync(pidFile, "utf8"));
        await within(m.cancel(state.id), 15_000, "cancel hung on a survivor holding streams");
        assert.equal(state.status, "cancelled");
        assert.equal(processAlive(hiddenPid), true, "the hidden survivor may remain after cancel");
      } finally {
        if (hiddenPid !== undefined) {
          try {
            process.kill(hiddenPid, "SIGKILL");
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
