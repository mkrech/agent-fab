// srt reparented grandchild: a finished run's shutdown ends a reparented detached grandchild.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, describe, it } from "node:test";
import { assertKillWaitedForGrace, cleanupSrtTests, processAlive, restartFixture, srtReady, withEnv } from "./srt-helpers.ts";

describe("srt reparented grandchild after shutdown", () => {
  it("shutdown ends the reparented grandchild of a finished run", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // the command stage's direct process exited and the run succeeded before shutdown
      const stopped = await startRun("shutdown");
      assert.equal(processAlive(stopped.grandchildPid), true, "the grandchild outlived its direct process and the run");
      const started = Date.now();
      await stopped.m.shutdown();
      assertKillWaitedForGrace(started, "shutdown of a finished run");
      assert.equal(existsSync(stopped.termFile), true, "the grandchild got SIGTERM first");
      assert.equal(processAlive(stopped.grandchildPid), false, "shutdown ended the reparented grandchild of a finished run");
    });
  });
});

after(cleanupSrtTests);
