// srt reparented grandchild: after a return, cancel ends the old sandbox's reparented grandchild.

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assertKillWaitedForGrace, cleanupSrtTests, processAlive, restartFixture, srtReady, waitFor, withEnv } from "./srt-helpers.ts";

describe("srt reparented grandchild after return and cancel", () => {
  it("cancel ends the old sandbox's reparented grandchild after a return", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // return starts a new runner and sandbox; cancel still ends the old sandbox's descendant
      const returnedCancel = await startRun("return-cancel");
      writeFileSync(join(returnedCancel.state.worktree, "hold"), "1");
      await returnedCancel.m.returnRun(returnedCancel.state.id, "look again");
      await waitFor(() => existsSync(join(returnedCancel.state.worktree, "hold-prompt-started")), 30_000);
      assert.equal(processAlive(returnedCancel.grandchildPid), true, "the old sandbox's grandchild is still there after the restart");
      const started = Date.now();
      await returnedCancel.m.cancel(returnedCancel.state.id);
      assertKillWaitedForGrace(started, "cancel after a return");
      assert.equal(existsSync(returnedCancel.termFile), true, "the old sandbox's grandchild got SIGTERM first");
      assert.equal(processAlive(returnedCancel.grandchildPid), false, "cancel ended the old sandbox's reparented grandchild after a return");
      await waitFor(() => returnedCancel.state.status === "cancelled");
      await returnedCancel.m.discard(returnedCancel.state.id);
    });
  });
});

after(cleanupSrtTests);
