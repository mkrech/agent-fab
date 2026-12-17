// The dialog before an autopilot pass: the plan as a list that scrolls, the keys always in sight.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/tui/terminal-text.ts";
import type { AutoPreview } from "../src/board/auto.ts";
import { AutopilotDialog } from "../src/tui/dialogs.ts";

const ticket = (n: number, title = `Day ${n}`) => ({ id: `aoc/${n}`, number: String(n), title });
const days = (from: number, count: number) => Array.from({ length: count }, (_, i) => ticket(from + i));
const plan = (over: Partial<AutoPreview> = {}): AutoPreview => ({ feature: "aoc", from: "main", maxTickets: 10, hours: 8, order: days(38, 3), skipped: [], beyond: [], ...over });

function open(p: AutoPreview) {
  const got: string[] = [];
  const dialog = new AutopilotDialog(p, () => got.push("yes"), () => got.push("no"));
  const show = (width = 120, height = 40) => dialog.render(width, height).map((l) => stripTerminalSequences(l));
  return { dialog, got, show };
}

describe("the autopilot's start dialog", () => {
  it("shows the limits first, a line per ticket with its workflow, and why the others are left out", () => {
    const { show } = open(
      plan({
        order: [{ ...ticket(38, "A title that is much too long for the one line it has in a dialog of this width"), workflow: "quick-ticket" }, ticket(39)],
        skipped: [{ ...ticket(37), reason: "has run 56aa89 (running) of its own", kind: "own run" }],
        beyond: ["48"],
      }),
    );
    const text = show().join("\n");
    assert.match(text, /Start autopilot · aoc /);
    assert.match(text, /^│ 2 tickets, one after another · at most 8 h +│$/m);
    assert.match(text, /^│ onto a new branch auto\/aoc-<date> from main; main stays as it is +│$/m);
    assert.match(text, /^│ 38 {2}A title that is much too long [^\n]*… {2}quick-ticket +│$/m);
    assert.match(text, /^│ 39 {2}Day 39 +│$/m);
    assert.match(text, /Not run: +│\n│ 37 {2}has run 56aa89 \(running\) of its own/);
    assert.match(text, /Over the limit of 10: 48 /);
    assert.match(text, /│ y start · n cancel +│/);
    assert.doesNotMatch(text, /scroll|more/, "all of it fits");
  });

  it("says that it runs only the chosen tickets, and which empty pass it discards", () => {
    const text = open(plan({ only: ["aoc/38", "aoc/39", "aoc/40"], replaces: { id: "p1", branch: "auto/aoc-1" } })).show().join("\n");
    assert.match(text, /3 chosen tickets, one after another/);
    assert.match(text, /Pass p1 merged no ticket: it is discarded first \(its branch auto\/aoc-1 is/);
    assert.match(open(plan({ only: ["aoc/37", "aoc/38", "aoc/39", "aoc/40"] })).show().join("\n"), /3 of 4 chosen tickets, one/, "one of them cannot run");
    assert.match(open(plan({ order: days(1, 1) })).show().join("\n"), /│ 1 ticket, one/);
  });

  it("scrolls the list when it does not fit, sums up what is left out, and keeps the keys", () => {
    const skipped = days(60, 6).map((t) => ({ ...t, reason: "blocked by 59", kind: "blocked" as const }));
    const { dialog, show } = open(plan({ order: days(1, 30), skipped: [{ ...ticket(37), reason: "has run x", kind: "own run" }, ...skipped], beyond: ["70", "71"] }));
    const first = show(120, 24);
    assert.equal(first.length, 24);
    assert.match(first.join("\n"), /│ 1 +Day 1 [\s\S]*│ ↓ \d+ more/);
    assert.match(first.join("\n"), /Not run: 37 with its own run · 6 tickets blocked · 70, 71 over the limit of 10/);
    assert.match(first.join("\n"), /y start · n cancel · ↑↓ scroll/);

    dialog.handleInput("\x1b[B");
    dialog.handleInput("j");
    const moved = show(120, 24);
    assert.doesNotMatch(moved.join("\n"), /Day 2 /);
    assert.match(moved.join("\n"), /Day 3 [\s\S]*│ ↑ 2 · ↓ \d+ more/);
    assert.equal(moved.length, first.length, "the dialog keeps its size");
    for (let i = 0; i < 99; i++) dialog.handleInput("\x1b[B");
    assert.match(show(120, 24).join("\n"), /Over the limit of 10: 70, 71 +│\n│ ↑ \d+ more/);
    dialog.handleInput("k");
    assert.match(show(120, 24).join("\n"), /↓ 1 more/, "not stuck behind the end");
  });

  it("fits every window, down to the smallest, with the keys in sight", () => {
    const p = plan({ order: days(1, 40), replaces: { id: "p1", branch: "auto/aoc-1" }, beyond: ["70"], skipped: [{ ...ticket(37), reason: "has run x", kind: "own run" }] });
    for (const width of [34, 60, 80, 160]) {
      for (let height = 5; height <= 70; height++) {
        const lines = open(p).show(width, height);
        assert.ok(lines.length <= height, `${width}×${height}: ${lines.length} lines`);
        assert.ok(lines.every((l) => visibleWidth(l) === visibleWidth(lines[0]!) && visibleWidth(l) <= width), `${width}×${height}`);
        assert.match(lines.at(-2)!, /y start · n cancel/, `${width}×${height}`);
        assert.match(lines.join("\n"), /Day 1 /, `${width}×${height}`);
        assert.equal(/↑↓/.test(lines.at(-2)!), /↓ \d+ more/.test(lines.join("\n")), `${width}×${height}: the key only if there is more`);
      }
    }
  });

  it("keeps the discarded pass in sight before the rest of the words", () => {
    const p = plan({ order: days(1, 40), replaces: { id: "p1", branch: "auto/aoc-1" }, beyond: ["70"] });
    const text = open(p).show(100, 11).join("\n");
    assert.match(text, /Pass p1 merged no ticket/);
    assert.doesNotMatch(text, /Halts at/);
  });

  it("draws no control characters from a ticket", () => {
    const p = plan({ order: [{ ...ticket(1, "A\x1b[31m title"), workflow: "quick\x1b[31m-ticket" }], skipped: [{ ...ticket(2), reason: "no workflow \x1b[31mx", kind: "elsewhere" }] });
    assert.ok(open(p).dialog.render(120, 40).every((l) => !l.includes("\x1b[31m")));
  });

  it("starts with y only: j moves down here", () => {
    const { dialog, got } = open(plan());
    for (const key of ["j", "J", "\r", " "]) dialog.handleInput(key);
    assert.deepEqual(got, []);
    for (const key of ["y", "n", "\x1b"]) dialog.handleInput(key);
    assert.deepEqual(got, ["yes", "no", "no"]);
  });
});
