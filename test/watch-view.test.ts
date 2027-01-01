// The watch view (⏎ on a running line): what is around a run's live log, which the screen draws
// (test/ui/screen.test.ts): its title and state above, the steer input and the keys below.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "../src/tui/terminal-text.ts";
import type { RunState } from "../src/engine/types.ts";
import { WATCH_BOTTOM, WATCH_TOP, renderWatch, type WatchModel } from "../src/tui/watch-view.ts";
import { strip as stripText } from "./helpers.ts";

/** Stripped lines as a list, for the assertions that index the screen's rows */
const strip = (lines: readonly string[]) => lines.map((l) => stripText(l).trimEnd());

const run = {
  id: "r1",
  title: "Add rate limiting",
  repoName: "app",
  status: "waiting",
  currentNode: "approve",
  pending: { title: "Accept plan?" },
  history: [],
  stats: { tokens: 0, cost: 0 },
} as unknown as RunState;

const model = (over: Partial<WatchModel> = {}): WatchModel => ({
  run,
  below: 0,
  inputLine: "",
  mode: "steer",
  canSteer: true,
  now: 0,
  ...over,
});

describe("renderWatch", () => {
  it("fills exactly the screen: header with run and status, room for the log, input and keys", () => {
    const lines = renderWatch(model(), 80, 12);
    assert.equal(lines.length, 12);
    for (const l of lines) assert.equal(visibleWidth(l), 80);
    const shown = strip(lines);
    assert.match(shown[0]!, /^ ← app · Add rate limiting · approve +\? Accept plan\?$/);
    assert.equal(shown[1], "─".repeat(80));
    assert.deepEqual(shown.slice(WATCH_TOP, 12 - WATCH_BOTTOM), Array(7).fill(""));
    assert.equal(shown[9], "─".repeat(80));
    assert.equal(shown[10], " steer ›");
    assert.match(shown[11]!, /⏎ send .* esc back$/);
  });

  it("says how far the log is scrolled up", () => {
    assert.doesNotMatch(strip(renderWatch(model(), 100, 10))[9]!, /↑\d+ lines/);
    assert.match(strip(renderWatch(model({ below: 3 }), 110, 10))[9]!, /↑3 lines – End follows the end again$/);
  });

  it("shows the steer or follow-up input only while the run can be steered", () => {
    assert.equal(strip(renderWatch(model({ inputLine: "Focus on the tests" }), 60, 8))[6], " steer › Focus on the tests");
    assert.equal(strip(renderWatch(model({ inputLine: "Then the docs", mode: "followUp" }), 60, 8))[6], " follow-up › Then the docs");
    const blocked = strip(renderWatch(model({ inputLine: "typed before", canSteer: false }), 60, 8))[6]!;
    assert.equal(blocked, " (steering is only possible during agent and prompt stages)");
    assert.doesNotMatch(blocked, /typed before/);
  });

  it("never draws more rows than the screen has, even if it is tiny", () => {
    const lines = renderWatch(model(), 30, 4);
    assert.equal(lines.length, 4);
    for (const l of lines) assert.equal(visibleWidth(l), 30);
  });

  it("shortens the model in the status line so the title stays at 90 columns", () => {
    const running = {
      ...run,
      status: "running",
      pending: undefined,
      currentType: "agent",
      verifyStarted: false,
      model: "my-lan-server-DeepSeek-V4.1-Flash-1214/DeepSeek-V4.1-Flash-1214",
      stats: { tokens: 12_000, cost: 0.5 },
      history: [],
    } as unknown as RunState;
    const header = strip(renderWatch(model({ run: running }), 90, 8))[0]!;
    assert.match(header, /Add rate limiting/);
    assert.match(header, /DeepSeek-V4\.1-Flash-1214/);
    assert.match(header, /12k tok · \$0\.50/);
    assert.doesNotMatch(header, /my-lan-server/);
  });
});
