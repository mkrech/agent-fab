// srt stopping sandbox processes: stopping a sandbox waits for SIGTERM-ignoring descendants,
// stopping one process leaves another alive, and stopAll returns when a hidden survivor holds streams.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { srtProvider } from "../src/exec/srt.ts";
import {
  assertKillWaitedForGrace,
  cleanupSrtTests,
  doubleForkRootScript,
  makeRunFixture,
  openFixture,
  processAlive,
  srtReady,
  tempDir,
  termFileOf,
  waitFor,
  waitForDoubleFork,
  withEnv,
  within,
} from "./srt-helpers.ts";

describe("srt stopping sandbox processes", () => {
  it("stopping a sandbox waits for a SIGTERM-ignoring descendant until the whole process group is gone", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-stop-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const pidFile = join(fixture.worktree, "child.pid");
        const intermediatePidFile = join(fixture.worktree, "intermediate.pid");
        const termFile = termFileOf(pidFile);
        const proc = sandbox.spawn(process.execPath, ["-e", doubleForkRootScript(pidFile, intermediatePidFile)], { stdin: "none" });
        const { grandchildPid, intermediatePid } = await waitForDoubleFork(pidFile, intermediatePidFile);
        assert.equal(processAlive(intermediatePid), false, "the intermediate parent exited and the grandchild was reparented");
        const started = Date.now();
        await proc.stop();
        assertKillWaitedForGrace(started, "stopping the sandbox");
        assert.equal(existsSync(termFile), true, "the descendant got SIGTERM before SIGKILL");
        assert.equal(processAlive(grandchildPid), false, "the reparented detached grandchild is gone when stop resolves");
        const exit = await proc.exit;
        assert.notEqual(exit.code, 0);
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it("stopping one process in a sandbox leaves another process of the same sandbox alive", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-stop-one-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const pidFile = join(fixture.worktree, "other-process.pid");
        const a = sandbox.spawn(
          process.execPath,
          ["-e", `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
          { stdin: "none" },
        );
        await waitFor(() => existsSync(pidFile), 10_000);
        const pidA = Number(readFileSync(pidFile, "utf8"));
        const b = sandbox.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdin: "none" });
        await b.stop();
        assert.equal(processAlive(pidA), true, "stopping another process leaves this one alive");
        await a.stop();
        assert.equal(processAlive(pidA), false);
      } finally {
        await sandbox.stopAll?.().catch(() => {});
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it("stopAll returns when a hidden env-emptied survivor still holds stdout and stderr", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-hidden-stopall-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    let hiddenPid: number | undefined;
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const hiddenPidFile = join(fixture.worktree, "hidden.pid");
        const script = `const { spawn } = require("node:child_process"); spawn("/bin/sh", ["-c", ${JSON.stringify(`echo $$ > '${hiddenPidFile}'; exec /bin/sleep 20`)}], { detached: true, env: {}, stdio: ["ignore", 1, 2] }).unref(); process.exit(0);`;
        const proc = sandbox.spawn(process.execPath, ["-e", script], { stdin: "none" });
        await waitFor(() => existsSync(hiddenPidFile) && readFileSync(hiddenPidFile, "utf8").trim() !== "", 10_000);
        hiddenPid = Number(readFileSync(hiddenPidFile, "utf8"));
        assert.equal(processAlive(hiddenPid), true);
        await within(proc.exited ?? proc.exit, 5_000, "the direct process did not exit");
        await within(sandbox.stopAll!(), 8_000, "stopAll hung on a survivor holding streams");
        assert.equal(processAlive(hiddenPid), true, "the hidden survivor may survive stopAll");
      } finally {
        if (hiddenPid !== undefined) {
          try {
            process.kill(hiddenPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });
});

after(cleanupSrtTests);
