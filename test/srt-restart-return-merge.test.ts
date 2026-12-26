// srt reparented grandchild: after a return, merge ends the old sandbox's reparented grandchild.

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

describe("srt reparented grandchild after return and merge", () => {
  it("merge ends the old sandbox's reparented grandchild after a return", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const { personHome, startRun } = restartFixture();
    await withEnv({ HOME: personHome }, async () => {
      // return finishes in a new runner; merge still ends the old sandbox's descendant
      const returnedMerge = await startRun("return-merge");
      const beforeReturn = returnedMerge.state.history.length;
      await returnedMerge.m.returnRun(returnedMerge.state.id, "again");
      await waitFor(() => returnedMerge.state.status === "succeeded" && returnedMerge.state.history.length > beforeReturn, 30_000);
      assert.equal(returnedMerge.state.status, "succeeded", returnedMerge.state.error);
      assert.equal(processAlive(returnedMerge.grandchildPid), true, "the old sandbox's grandchild is still there after the returned runner finished");
      const started = Date.now();
      const merging = returnedMerge.m.merge(returnedMerge.state.id);
      await waitFor(() => existsSync(returnedMerge.termFile), 15_000);
      const termAt = Number(readFileSync(returnedMerge.termFile, "utf8"));
      await merging;
      assertKillWaitedForGrace(started, "merge after a return");
      assertKillWaitedAfterSigtermAt(termAt, "merge after a return");
      assert.equal(processAlive(returnedMerge.grandchildPid), false, "merge ended the old sandbox's reparented grandchild after a return");
    });
  });
});

after(cleanupSrtTests);
