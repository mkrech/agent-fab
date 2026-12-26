// srt reparented grandchild: after a resume, shutdown ends the old sandbox's reparented grandchild.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, describe, it } from "node:test";
import { assertKillWaitedForGrace, cleanupSrtTests, processAlive, restartFixture, srtReady, withEnv } from "./srt-helpers.ts";

describe("srt reparented grandchild after resume and shutdown", () => {
  it("shutdown ends the old sandbox's reparented grandchild after a resume", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // resume starts a new runner; shutdown still ends the old sandbox's descendant
      const resumed = await startRun("resume-shutdown");
      resumed.state.status = "interrupted";
      await resumed.m.resume(resumed.state.id);
      const started = Date.now();
      await resumed.m.shutdown();
      assertKillWaitedForGrace(started, "shutdown after a resume");
      assert.equal(existsSync(resumed.termFile), true, "the old sandbox's grandchild got SIGTERM first");
      assert.equal(processAlive(resumed.grandchildPid), false, "shutdown ended the old sandbox's reparented grandchild after a resume");
    });
  });
});

after(cleanupSrtTests);
