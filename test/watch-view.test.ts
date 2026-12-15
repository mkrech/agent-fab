// The watch view (w on a running line): a run's live log with node headers, wrapped to the width,
// scrolled from the end, and the steer input below it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { LogEntry, RunState } from "../src/engine/types.ts";
import { c } from "../src/tui/draw.ts";
import { formatLog, renderWatch, type WatchModel } from "../src/tui/watch-view.ts";

const strip = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd());

/** A log entry; without a node ID (as in the tests of a single node) it gets no header */
const entry = (kind: LogEntry["kind"], text: string, nodeId = ""): LogEntry => ({ t: 0, nodeId, kind, text });
const text = (t: string, nodeId?: string) => entry("text", t, nodeId);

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
  log: [],
  scrollBack: 0,
  inputLine: "",
  mode: "steer",
  canSteer: true,
  now: 0,
  ...over,
});

describe("formatLog", () => {
  it("starts each node with a header as wide as the view, after a blank line", () => {
    const lines = formatLog([text("a", "plan"), text("b", "plan"), text("c", "work"), text("d")], 20);
    assert.deepEqual(strip(lines), ["", `── plan ${"─".repeat(12)}`, "a", "b", "", `── work ${"─".repeat(12)}`, "c", "d"]);
    assert.equal(visibleWidth(lines[1]!), 20);
    assert.equal(lines[1], c.magenta(`── plan ${"─".repeat(12)}`));
    // a node ID longer than the view gets no negative rule
    assert.deepEqual(strip(formatLog([text("x", "a-very-long-node-id")], 10)).slice(0, 2), ["", "── a-very-long-node-id"]);
  });

  it("wraps text to the width, trims it and leaves out empty text", () => {
    const lines = strip(formatLog([text("  one two three four five six seven  "), text("   \n  ")], 10));
    assert.deepEqual(lines, ["one two", "three four", "five six", "seven"]);
    for (const l of lines) assert.ok(visibleWidth(l) <= 10, l);
  });

  it("shows tools, their results, commands and the other kinds each in their own way", () => {
    const log: LogEntry[] = [
      entry("tool", "read src/limits.ts"),
      entry("tool_end", "120 lines"),
      entry("command", "$ npm test\nok 1 - limits\n"),
      entry("user", "steer › Focus on the tests"),
      entry("error", "Network error"),
      entry("info", "Stop requested"),
    ];
    const lines = formatLog(log, 40);
    assert.deepEqual(strip(lines), ["▸ read src/limits.ts", "  120 lines", "$ npm test", "ok 1 - limits", "steer › Focus on the tests", "Network error", "• Stop requested"]);
    // the command's prompt line stands out from its output; the trailing newline adds no line
    assert.equal(lines[2], c.yellow("$ npm test"));
    assert.equal(lines[3], c.gray("ok 1 - limits"));
    assert.equal(lines[5], c.red("Network error"));
    // one-line kinds are cut to the width, not wrapped
    assert.deepEqual(strip(formatLog([entry("tool", "bash npm run test -- --watch")], 12)), ["▸ bash npm …"]);
  });

  it("keeps only the last four lines of thinking, indented and dimmed", () => {
    const thinking = ["first", "second", "third", "fourth", "fifth", "sixth"].join("\n");
    assert.deepEqual(strip(formatLog([entry("thinking", thinking)], 40)), ["  … 2 lines of thinking", "  third", "  fourth", "  fifth", "  sixth"]);
    assert.deepEqual(strip(formatLog([entry("thinking", "short")], 40)), ["  short"]);
    assert.equal(formatLog([entry("thinking", "short")], 40)[0], c.dim(c.italic("  short")));
  });

  it("strips terminal sequences an agent printed", () => {
    assert.deepEqual(formatLog([text("\u001b[31mred\u001b[0m \u0007bell")], 40), [c.white("red bell")]);
  });
});

describe("renderWatch", () => {
  it("fills exactly the screen: header with run and status, log, input and keys", () => {
    const lines = renderWatch(model({ log: [text("Reading the code", "work")] }), 80, 12);
    assert.equal(lines.length, 12);
    for (const l of lines) assert.equal(visibleWidth(l), 80);
    const shown = strip(lines);
    assert.match(shown[0]!, /^ ← app · Add rate limiting · approve +\? Accept plan\?$/);
    assert.equal(shown[1], "─".repeat(80));
    assert.deepEqual(shown.slice(2, 5), ["", ` ── work ${"─".repeat(70)}`, " Reading the code"]);
    assert.deepEqual(shown.slice(5, 9), ["", "", "", ""], "the log is padded down to the input");
    assert.equal(shown[9], "─".repeat(80));
    assert.equal(shown[10], " steer ›");
    assert.match(shown[11]!, /⏎ send .* esc back$/);
  });

  it("says so while there is no output yet", () => {
    assert.equal(strip(renderWatch(model(), 70, 10))[2], " No output yet. Output appears as soon as pi is working.");
  });

  it("follows the end, scrolls back by lines and stops at the start", () => {
    const log = Array.from({ length: 20 }, (_, i) => text(`line ${i + 1}`));
    // 10 rows: header 2, input 3, so 5 lines of log
    const body = (scrollBack: number) => strip(renderWatch(model({ log, scrollBack }), 50, 10)).slice(2, 7);
    const footer = (scrollBack: number) => strip(renderWatch(model({ log, scrollBack }), 50, 10))[9]!;

    assert.deepEqual(body(0), [" line 16", " line 17", " line 18", " line 19", " line 20"]);
    assert.doesNotMatch(footer(0), /↑\d+ lines/);
    assert.deepEqual(body(3), [" line 13", " line 14", " line 15", " line 16", " line 17"]);
    assert.match(footer(3), /↑3 lines – End follows the end again$/);
    // further back than the log goes: the first lines, and the footer names the real distance
    assert.deepEqual(body(100), [" line 1", " line 2", " line 3", " line 4", " line 5"]);
    assert.match(footer(100), /↑15 lines/);
  });

  it("shows the steer or follow-up input only while the run can be steered", () => {
    assert.equal(strip(renderWatch(model({ inputLine: "Focus on the tests" }), 60, 8))[6], " steer › Focus on the tests");
    assert.equal(strip(renderWatch(model({ inputLine: "Then the docs", mode: "followUp" }), 60, 8))[6], " follow-up › Then the docs");
    const blocked = strip(renderWatch(model({ inputLine: "typed before", canSteer: false }), 60, 8))[6]!;
    assert.equal(blocked, " (steering is only possible during agent and prompt stages)");
    assert.doesNotMatch(blocked, /typed before/);
  });

  it("never draws more rows than the screen has, even if it is tiny", () => {
    const lines = renderWatch(model({ log: [text("a"), text("b")] }), 30, 4);
    assert.equal(lines.length, 4);
    for (const l of lines) assert.equal(visibleWidth(l), 30);
  });
});
