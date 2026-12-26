// srt cancel and shutdown wait for a stage that is still in headOf before any agent or command starts.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  cleanupSrtTests,
  createManager,
  git,
  processAlive,
  REAL_GIT,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt cancelling and shutting down during headOf", () => {
  it("cancel and shutdown wait for a stage that is still in headOf before any agent or command starts", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-headof-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const binDir = join(root, "git-bin");
    mkdirSync(binDir);
    const wrapper = join(binDir, "git");
    const quotedGit = `'${REAL_GIT.replace(/'/g, `'\\''`)}'`;
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ -n "$AGENT_FAB_SANDBOX_PROCESS" ]; then
  case " $* " in
    *" rev-parse HEAD "*)
      echo $$ > git-head.pid
      echo started > git-head.started
      sleep 30
      ;;
  esac
fi
exec ${quotedGit} "$@"
`,
      { mode: 0o755 },
    );
    const fakePi = join(root, "fake-pi-headof.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("pi-started", String(process.pid));
createInterface({ input: process.stdin }).on("line", () => {});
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
    const hostPath = process.env.PATH ?? "";
    const startRun = async (repo: string) => {
      const m = createManager({ repo, piCommand: fakePi, sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await m.createRun(info.path, "HeadOf", { task: "HeadOf" });
      const started = join(state.worktree, "git-head.started");
      const pidFile = join(state.worktree, "git-head.pid");
      await waitFor(() => existsSync(started) && existsSync(pidFile), 15_000);
      return { m, state, gitPid: Number(readFileSync(pidFile, "utf8")) };
    };
    await withEnv({ HOME: personHome, PATH: `${binDir}:${hostPath}` }, async () => {
      const a = await startRun(makeRepo("cancel"));
      await a.m.cancel(a.state.id);
      assert.equal(processAlive(a.gitPid), false, "cancel ended the in-flight headOf git process");
      assert.equal(existsSync(join(a.state.worktree, "pi-started")), false, "no agent started after cancellation");
      assert.equal(a.state.status, "cancelled");
      await a.m.discard(a.state.id);

      const b = await startRun(makeRepo("shutdown"));
      await b.m.shutdown();
      assert.equal(processAlive(b.gitPid), false, "shutdown ended the in-flight headOf git process");
      assert.equal(existsSync(join(b.state.worktree, "pi-started")), false, "no agent started after shutdown");
      assert.equal(b.m.get(b.state.id)!.state.status, "interrupted");
    });
  });
});

after(cleanupSrtTests);
