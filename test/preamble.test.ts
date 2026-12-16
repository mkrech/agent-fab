// What a stage is told about the stages before it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDelta, buildPreamble } from "../src/engine/preamble.ts";
import type { RunState, StageRecord } from "../src/engine/types.ts";

const stage = (nodeId: string, type = "agent") => ({ nodeId, type, status: "succeeded" }) as StageRecord;
const state = {
  id: "r1", workflowName: "W", goal: "g", branch: "run/r1", baseBranch: "main",
  history: [stage("implement"), stage("checks", "command"), stage("review"), stage("second_review"), stage("implement")],
  context: { "response.implement": "built it", "response.review": "criterion 2 open", "response.second_review": "leaks a handle" },
} as unknown as RunState;

describe("answers of earlier stages", () => {
  it("a thread gets all answers since its last turn, in their order", () => {
    assert.match(buildDelta(state, 1, 4)!, /Response from review:\n```\ncriterion 2 open\n```\n\nResponse from second_review:\n```\nleaks a handle/);
  });

  it("a new session sees all that an earlier review noted", () => {
    const notes = Array.from({ length: 5 }, (_, i) => `src/a.ts: ${"what is wrong and how to see it ".repeat(15)}(point ${i + 1})`);
    const text = buildPreamble({ ...state, context: { ...state.context, second_review_notes: notes } }, "compact");
    for (let i = 1; i <= 5; i++) assert.ok(text.includes(`(point ${i})`), `point ${i}`);
  });

  it("so does a thread whose session was lost; any other new session gets the last answer", () => {
    const lost = buildPreamble(state, "summary:high", undefined, 1);
    assert.match(lost, /Last response from review:[\s\S]*Last response from second_review:/);
    const fresh = buildPreamble({ ...state, history: state.history.slice(0, 4) }, "compact");
    assert.doesNotMatch(fresh, /Last response from review:/);
    assert.match(fresh, /Last response from second_review:/);
  });
});
