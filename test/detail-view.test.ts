// A run beside the list (v): how its path and its result fit into the space.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunState } from "../src/engine/types.ts";
import { renderBesideRun, renderDetail } from "../src/tui/detail-view.ts";
import { stripTerminalSequences, visibleWidth } from "../src/tui/terminal-text.ts";

const stage = (nodeId: string, status = "succeeded", extra: object = {}) => ({ nodeId, label: nodeId, type: "agent", status, visit: 1, startedAt: 0, endedAt: 5000, ...extra });
const run = (extra: object) => ({ id: "a", title: "02: Limits", status: "running", currentNode: "fix", history: [], context: {}, visits: {}, stats: { tokens: 0, cost: 0 }, createdAt: 0, updatedAt: 0, baseBranch: "main", ...extra }) as unknown as RunState;
const show = (state: RunState, width = 52, height = 24, unvisited: string[] = []) => {
  const { lines, log } = renderBesideRun({ run: state, unvisited, now: 60_000 }, width, height);
  for (const l of lines) assert.equal(visibleWidth(l), width, l);
  assert.ok(lines.length <= height, `${lines.length} lines in ${height}`);
  return { text: lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n"), lines: lines.length, log };
};

describe("renderBesideRun", () => {
  it("shows the last stages of a long path and leaves room for the log", () => {
    const history = Array.from({ length: 40 }, (_, i) => stage(`step${i}`));
    const { text, lines, log } = show(run({ history, visits: { step1: 2, step2: 3 } }));
    assert.match(text, /─ Path · 40 stages · 2 loops ─/);
    assert.match(text, /… 31 earlier, o shows all\n ✓ step31 /);
    assert.match(text, /✓ step39 /);
    assert.ok(log && lines <= 16, `the log has the rest of 24 (${lines})`);
  });

  it("names the stages a run has not visited only while it can go on", () => {
    assert.match(show(run({}), 52, 24, ["review", "fix"]).text, /○ not visited: review, fix/);
    assert.doesNotMatch(show(run({ status: "succeeded" }), 52, 24, ["review", "fix"]).text, /not visited/);
  });

  it("cuts a long result and says how to see the rest", () => {
    const history = [stage("start", "succeeded", { type: "start" }), stage("review"), stage("exit", "succeeded", { type: "exit" })];
    const { text, log } = show(run({ status: "succeeded", history, context: { "response.review": Array.from({ length: 60 }, (_, i) => `- point ${i}`).join("\n") } }));
    assert.equal(log, false);
    assert.match(text, /─ Last response · review ─[\s\S]*- point 0\n[\s\S]*… \d+ more lines, o shows all$/, "the last stage that put something out, not exit");
  });

  it("says so when nothing is there, and fits a small window", () => {
    assert.match(show(run({ status: "cancelled" })).text, /No output saved/);
    show(run({ status: "failed", error: "a reason that is a good deal longer than the line has room for", history: [stage("implement", "failed", { error: "boom" })] }), 48, 12);
  });

  it("says a run that failed on a model error can be resumed with r", () => {
    const { text } = show(run({ status: "failed", error: "Model call failed: 429 Too Many Requests", modelError: true, history: [stage("review", "failed", { error: "Model call failed: 429 Too Many Requests" })] }));
    assert.match(text, /429 Too Many Requests[\s\S]*resume[\s\S]*with r/);
  });

  it("shows the model of the selected agent stage, and nothing when it has none", () => {
    const state = run({
      status: "succeeded",
      history: [stage("implement", "succeeded", { model: "prov/actual" }), stage("review", "succeeded")],
    });
    const detail = (i: number) =>
      stripTerminalSequences(renderDetail({ run: state, stageIndex: i, scroll: 0, unvisited: [], now: 60_000 }, 160, 30).join("\n"));
    assert.match(detail(0), /Model\s+prov\/actual/);
    assert.doesNotMatch(detail(1), /Model/);
  });

  it("shortens the model in the status line so tokens and cost stay beside the list at 60 columns", () => {
    const longModel = "my-lan-server-DeepSeek-V4.1-Flash-1214/DeepSeek-V4.1-Flash-1214";
    const state = run({
      status: "running",
      currentType: "agent",
      verifyStarted: false,
      model: longModel,
      stats: { tokens: 12_000, cost: 0.5 },
      history: [],
    });
    const { text } = show(state, 60, 24);
    assert.match(text, /DeepSeek-V4\.1-Flash-1214/);
    assert.match(text, /12k tok · \$0\.50/);
    assert.doesNotMatch(text, /my-lan-server/);
    const details = stripTerminalSequences(
      renderDetail({ run: run({ status: "succeeded", history: [stage("implement", "succeeded", { model: longModel })] }), stageIndex: 0, scroll: 0, unvisited: [], now: 60_000 }, 160, 30).join("\n"),
    );
    assert.ok(details.includes(longModel), "the full model stays in the stage's details");
  });
});
