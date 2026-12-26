// srt command stage timeout: the timeout ends the sandbox and a SIGTERM-ignoring descendant.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runShellIn } from "../src/exec/local.ts";
import { srtProvider } from "../src/exec/srt.ts";
import {
  assertKillWaitedAfterSigterm,
  cleanupSrtTests,
  doubleForkRootScript,
  makeRunFixture,
  openFixture,
  processAlive,
  srtReady,
  tempDir,
  termFileOf,
  waitForDoubleFork,
  withEnv,
} from "./srt-helpers.ts";

describe("srt command stage timeout", () => {
  it("a command stage timeout ends the sandbox and a SIGTERM-ignoring descendant", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-timeout-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const pidFile = join(fixture.worktree, "timeout-child.pid");
        const intermediatePidFile = join(fixture.worktree, "timeout-intermediate.pid");
        writeFileSync(join(fixture.worktree, "stubborn.js"), `${doubleForkRootScript(pidFile, intermediatePidFile)}\n`);
        const timedOut = runShellIn(sandbox, {
          cwd: fixture.worktree,
          script: "node stubborn.js & wait",
          language: "shell",
          timeoutMs: 1500,
          signal: new AbortController().signal,
          env: {},
          onOutput: () => {},
        });
        const { grandchildPid, intermediatePid } = await waitForDoubleFork(pidFile, intermediatePidFile);
        assert.equal(processAlive(intermediatePid), false, "intermediate exited");
        const result = await timedOut;
        assert.equal(result.timedOut, true);
        const termFile = termFileOf(pidFile);
        assert.equal(existsSync(termFile), true, "the descendant got SIGTERM first");
        assertKillWaitedAfterSigterm(termFile, "the command stage timeout");
        assert.equal(processAlive(grandchildPid), false, "the reparented detached grandchild is gone when the timeout stage returns");
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });
});

after(cleanupSrtTests);
