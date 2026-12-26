// srt cancel and shutdown wait for an agent that never finishes startup.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt cancelling and shutting down during agent startup", () => {
  it("cancel and shutdown wait for an agent that never finishes startup", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-startup-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    const fakePi = join(root, "fake-pi-startup.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("startup-pi.pid", String(process.pid));
spawn(process.execPath, ["-e", 'const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync("startup-child.pid.term", String(Date.now())); }); fs.writeFileSync("startup-child.pid", String(process.pid)); setInterval(() => {}, 1000);'], { stdio: "ignore", detached: true });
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
    const startRun = async (repo: string) => {
      const m = createManager({ repo, backends: [createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi })], sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await m.createRun(info.path, "Startup", { task: "Startup" });
      const piPidFile = join(state.worktree, "startup-pi.pid");
      const childPidFile = join(state.worktree, "startup-child.pid");
      await waitFor(() => existsSync(piPidFile) && existsSync(childPidFile), 20_000);
      return {
        m,
        state,
        piPid: Number(readFileSync(piPidFile, "utf8")),
        childPid: Number(readFileSync(childPidFile, "utf8")),
      };
    };
    await withEnv({ HOME: personHome }, async () => {
      const a = await startRun(makeRepo("cancel"));
      const cancelStarted = Date.now();
      await a.m.cancel(a.state.id);
      assertKillWaitedForGrace(cancelStarted, "cancel during agent startup");
      assert.equal(existsSync(join(a.state.worktree, termFileOf("startup-child.pid"))), true, "the detached descendant got SIGTERM first");
      assert.equal(processAlive(a.piPid), false, "cancel ended pi before returning");
      assert.equal(processAlive(a.childPid), false, "cancel ended the detached descendant before returning");
      assert.equal(a.state.status, "cancelled");
      await a.m.discard(a.state.id);

      const b = await startRun(makeRepo("shutdown"));
      const shutdownStarted = Date.now();
      await b.m.shutdown();
      assertKillWaitedForGrace(shutdownStarted, "shutdown during agent startup");
      assert.equal(existsSync(join(b.state.worktree, termFileOf("startup-child.pid"))), true, "the detached descendant got SIGTERM first");
      assert.equal(processAlive(b.piPid), false, "shutdown ended pi before returning");
      assert.equal(processAlive(b.childPid), false, "shutdown ended the detached descendant before returning");
      assert.equal(b.m.get(b.state.id)!.state.status, "interrupted");
    });
  });
});

after(cleanupSrtTests);
