import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fabEnv, fabVars, startedByFab } from "../src/env.ts";

const NAMES = ["AGENT_FAB_X_TEST", "PI_FAB_X_TEST", "AGENT_FAB", "PI_FAB"];
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));

afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
});

describe("env (AGENT_FAB_* with PI_FAB_* as fallback)", () => {
  it("reads AGENT_FAB_<name> first, otherwise PI_FAB_<name>", () => {
    delete process.env.AGENT_FAB_X_TEST;
    delete process.env.PI_FAB_X_TEST;
    assert.equal(fabEnv("X_TEST"), undefined);
    process.env.PI_FAB_X_TEST = "old";
    assert.equal(fabEnv("X_TEST"), "old");
    process.env.AGENT_FAB_X_TEST = "new";
    assert.equal(fabEnv("X_TEST"), "new");
  });

  it("passes variables on under both names", () => {
    assert.deepEqual(fabVars({ RUN_ID: "r1" }), { AGENT_FAB_RUN_ID: "r1", PI_FAB_RUN_ID: "r1" });
  });

  it("recognizes both markers", () => {
    delete process.env.AGENT_FAB;
    delete process.env.PI_FAB;
    assert.equal(startedByFab(), false);
    process.env.PI_FAB = "1";
    assert.equal(startedByFab(), true);
    delete process.env.PI_FAB;
    process.env.AGENT_FAB = "1";
    assert.equal(startedByFab(), true);
  });
});
