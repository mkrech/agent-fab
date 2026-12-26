// srt reparented grandchild: after a return, shutdown ends the old sandbox's reparented grandchild.

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assertKillWaitedForGrace, cleanupSrtTests, processAlive, restartFixture, srtReady, waitFor, withEnv } from "./srt-helpers.ts";

describe("srt reparented grandchild after return and shutdown", () => {
  it("shutdown ends the old sandbox's reparented grandchild after a return", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // return starts a new runner and sandbox; shutdown still ends the old sandbox's descendant
      const returnedShutdown = await startRun("return-shutdown");
      writeFileSync(join(returnedShutdown.state.worktree, "hold"), "1");
      await returnedShutdown.m.returnRun(returnedShutdown.state.id, "look again");
      await waitFor(() => existsSync(join(returnedShutdown.state.worktree, "hold-prompt-started")), 30_000);
      const started = Date.now();
      await returnedShutdown.m.shutdown();
      assertKillWaitedForGrace(started, "shutdown after a return");
      assert.equal(existsSync(returnedShutdown.termFile), true, "the old sandbox's grandchild got SIGTERM first");
      assert.equal(processAlive(returnedShutdown.grandchildPid), false, "shutdown ended the old sandbox's reparented grandchild after a return");
    });
  });
});

after(cleanupSrtTests);
