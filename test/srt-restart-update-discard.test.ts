// srt reparented grandchild: after an update, discard ends the old sandbox's reparented grandchild.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import {
  assertKillWaitedAfterSigtermAt,
  assertKillWaitedForGrace,
  cleanupSrtTests,
  processAlive,
  restartFixture,
  srtReady,
  waitFor,
  withEnv,
} from "./srt-helpers.ts";

describe("srt reparented grandchild after update and discard", () => {
  it("discard ends the old sandbox's reparented grandchild after an update", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // update finishes in a new runner; discard still ends the old sandbox's descendant
      const updatedDiscard = await startRun("update-discard");
      const beforeUpdate = updatedDiscard.state.history.length;
      await updatedDiscard.m.update(updatedDiscard.state.id);
      await waitFor(() => updatedDiscard.state.status === "succeeded" && updatedDiscard.state.history.length > beforeUpdate, 30_000);
      assert.equal(updatedDiscard.state.status, "succeeded", updatedDiscard.state.error);
      assert.equal(processAlive(updatedDiscard.grandchildPid), true, "the old sandbox's grandchild is still there after the update");
      const started = Date.now();
      const discarding = updatedDiscard.m.discard(updatedDiscard.state.id);
      await waitFor(() => existsSync(updatedDiscard.termFile), 15_000);
      const termAt = Number(readFileSync(updatedDiscard.termFile, "utf8"));
      await discarding;
      assertKillWaitedForGrace(started, "discard after an update");
      assertKillWaitedAfterSigtermAt(termAt, "discard after an update");
      assert.equal(processAlive(updatedDiscard.grandchildPid), false, "discard ended the old sandbox's reparented grandchild after an update");
    });
  });
});

after(cleanupSrtTests);
