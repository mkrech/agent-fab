// The list, the board: one block per feature, a line per ticket with its run, the
// autopilot pass on the feature's head line, and keys that act on the selected line.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
import type { AutoPass } from "../src/board/auto.ts";
import type { Backlog, Ticket } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import type { RunState } from "../src/engine/types.ts";
import { BoardApp } from "../src/tui/app.ts";
import { SELECTED_BG, STRIPE_BG, withBg } from "../src/tui/draw.ts";
import { BANNER, buildRows, type ListInput, type ListRow, lastEvent, listHeader, listKeys, nextWanting, renderList, rowDetail, rowWindow, zebraStripes } from "../src/tui/list-view.ts";
import { CURRENT, formatVersion } from "../src/version.ts";

function ticket(feature: string, number: string, title: string, over: Partial<Ticket> = {}): Ticket {
  return {
    id: `${feature}/${number}`,
    feature,
    number,
    title,
    status: "ready-for-agent",
    blockedBy: [],
    openBlockers: [],
    state: "ready",
    criteria: { done: 0, total: 0 },
    path: `.scratch/${feature}/issues/${number}-x.md`,
    text: "",
    uncommitted: false,
    warnings: [],
    ...over,
  };
}

const done = (feature: string, number: string, title: string) => ticket(feature, number, title, { status: "resolved" });

function run(id: string, status: RunState["status"], over: Partial<RunState> = {}): RunState {
  return {
    id,
    title: `run ${id}`,
    status,
    repoName: "r",
    workflowName: "implement-ticket",
    workflowPath: "",
    worktree: `/tmp/wt-${id}`,
    branch: `run-${id}`,
    baseBranch: "main",
    inputs: {},
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: 0,
    updatedAt: 0,
    finishedAt: status === "running" || status === "waiting" ? undefined : 30_000,
    currentNode: "implement",
    ...over,
  } as unknown as RunState;
}

function pass(over: Partial<AutoPass> = {}): AutoPass {
  return {
    id: "p1",
    feature: "aoc",
    branch: "auto/aoc-x",
    from: "main",
    maxTickets: 4,
    deadline: Date.now() + 3_600_000,
    startedAt: 0,
    status: "running",
    tickets: [],
    ...over,
  };
}

const input = (over: Partial<ListInput>): ListInput => ({ tickets: [], runs: [], passes: [], allDone: false, filter: "", folds: new Map(), ...over });
const ids = (rows: readonly ListRow[]) =>
  rows.map((r) => (r.kind === "ticket" ? `${r.id}${r.run ? ` #${r.run.id}` : ""}${r.held ? " held" : ""}${r.plan ? ` ${r.plan}` : ""}` : r.id));
const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

describe("buildRows", () => {
  const aoc = [
    ticket("aoc", "01", "One"),
    ticket("aoc", "02", "Two"),
    ticket("aoc", "03", "Three", { state: "blocked", openBlockers: ["02"] }),
    ticket("aoc", "04", "Four"),
    ticket("aoc", "05", "Five"),
    done("aoc", "00", "Zero"),
  ];

  it("puts a pass's merged tickets first, marks its run and what it plans next, and folds the done ones", () => {
    const p = pass({
      maxTickets: 4,
      current: "r2",
      tickets: [
        { id: "aoc/01", number: "01", title: "One", path: "", result: "merged", run: "r1" },
        { id: "aoc/02", number: "02", title: "Two", path: "", result: "running", run: "r2" },
      ],
    });
    const runs = [run("r2", "running", { inputs: { ticket: aoc[1]!.path } })];
    const rows = buildRows(input({ tickets: [...aoc, done("old", "01", "Old")], runs, passes: [p] }));
    assert.deepEqual(ids(rows), [
      "feature:aoc",
      "aoc/01 held",
      "aoc/02 #r2",
      // 03 waits for 02, which runs now: planned once 02 merges; two places left of four
      "aoc/03 next",
      "aoc/04 planned",
      "aoc/05",
      "done:aoc",
      // nothing open: folded, after the active ones
      "feature:old",
    ]);
    const head = rows[0] as Extract<ListRow, { kind: "feature" }>;
    assert.equal(head.pass?.id, "p1");
    assert.deepEqual([head.open, head.done], [5, 1]);
    assert.equal((rows.at(-1) as Extract<ListRow, { kind: "feature" }>).folded, true);
  });

  it("shows an open pass whose tickets are not in the checkout (another branch), a closed one not", () => {
    const rows = buildRows(input({ passes: [pass(), pass({ id: "p0", feature: "old", closed: "merged" })] }));
    assert.deepEqual(ids(rows), ["feature:aoc"]);
    const keys = listKeys(rows[0], { onBoard: () => false, hasAutopilot: true, daemon: true });
    assert.match(keys, /x stop pass/);
    assert.deepEqual(ids(buildRows(input({ tickets: [ticket("aoc", "01", "One")], passes: [pass({ status: "stopped" })] }))), ["feature:aoc", "aoc/01"], "no second head with its tickets there");
  });

  it("shows done tickets with t, keeps a run without its ticket apart, filters, and unfolds by hand", () => {
    const loose = run("x1", "waiting");
    const rows = buildRows(input({ tickets: aoc, runs: [loose], allDone: true }));
    assert.deepEqual(ids(rows).slice(-4), ["done:aoc", "aoc/00", "runs:", "x1"]);
    assert.deepEqual(ids(buildRows(input({ tickets: aoc, runs: [loose], filter: "four" }))), ["feature:aoc", "aoc/04"]);
    const old = [done("old", "01", "Old")];
    assert.deepEqual(ids(buildRows(input({ tickets: old }))), ["feature:old"]);
    assert.deepEqual(ids(buildRows(input({ tickets: old, folds: new Map([["old", false]]) }))), ["feature:old", "done:old"]);
  });

  it("shows a box on the tickets a pass could run once one of their feature is checked", () => {
    const tickets = [
      ticket("aoc", "01", "A"),
      ticket("aoc", "02", "B", { status: "needs-triage", state: "waiting" }),
      ticket("aoc", "03", "C", { uncommitted: true }),
      ticket("aoc", "04", "D"),
      ticket("calc", "01", "Add"),
    ];
    const rows = buildRows(input({ tickets, checked: new Set(["aoc/04"]) }));
    const marks = renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now: 0, keys: "" }, 100, 14).map((l) =>
      stripTerminalSequences(l),
    );
    const line = (text: string) => {
      const m = marks.map((l) => /^. (\S) +(\d\d) {2}(\S+)/.exec(l)).find((m) => m?.[3] === text);
      return m ? `${m[1]} ${m[2]}  ${m[3]}` : undefined;
    };
    assert.match(marks.join("\n"), /aoc {2}4 open · 0 done · 1 checked/);
    assert.deepEqual([line("A"), line("B"), line("C"), line("D"), line("Add")], ["☐ 01  A", "◌ 02  B", "○ 03  C", "☑ 04  D", "○ 01  Add"]);
  });

  it("keeps a done ticket whose run waits for a decision among the open ones", () => {
    const delivered = run("d1", "succeeded", { inputs: { ticket: ".scratch/aoc/issues/00-x.md" } });
    const rows = buildRows(input({ tickets: aoc, runs: [delivered] }));
    assert.ok(ids(rows).includes("aoc/00 #d1"));
  });
});

describe("renderList", () => {
  it("draws the head line with its pass, a line per ticket, and the keys for the selected line", () => {
    const tickets = [ticket("aoc", "13", "Knights of the Dinner Table"), ticket("aoc", "14", "Reindeer Olympics")];
    const stopped = pass({ status: "stopped", reason: "stopped by you", current: "r13" });
    const runs = [run("r13", "cancelled", { inputs: { ticket: tickets[0]!.path } })];
    const rows = buildRows(input({ tickets, runs, passes: [stopped] }));
    const ctx = { hasAutopilot: true, daemon: true, onBoard: (id: string) => id === "r13" };
    const screen = (selected: number) =>
      plain(
        renderList(
          { runs, repoLabel: "~/aoc", demo: false, filter: "", filterActive: false, rows, selected, now: 30_000, keys: listKeys(rows[selected], ctx) },
          120,
          12,
        ),
      );
    const head = screen(0);
    assert.match(head, /▶▾ aoc {2}2 open · 0 done +⏸ autopilot p1 · stopped by you · 0 merged/);
    assert.match(head, / {2}■ {2}\d\d:\d\d {2}13 {2}Knights of the Dinner Table +■ cancelled +30s +#r13/, "when the run started, at 120 columns");
    assert.match(head, / {2}○ {9}14 {2}Reindeer Olympics +ready/);
    assert.match(head, /r resume pass {2}d discard pass and #r13 {2}⏎ pass log {2}space fold {2}tab next for you/);
    assert.doesNotMatch(head, /s new pass/, "its run is still there");
    assert.match(screen(1), / r resume #r13 {2}⏎ run {2}d discard #r13 {2}i ticket {2}tab/);
    assert.match(screen(2), / ⏎ ticket {2}s start {2}space check {2}tab/);
  });

  it("scrolls so the selected line shows, with how many more above and below", () => {
    assert.deepEqual(rowWindow(5, 4, 10), [0, 5]);
    assert.deepEqual(rowWindow(30, 0, 10), [0, 9], "the last line says ↓ n more");
    assert.deepEqual(rowWindow(30, 15, 10), [8, 16]);
    assert.deepEqual(rowWindow(30, 29, 10), [21, 30]);
  });

  it("stays where it is while the selected line is in view, and scrolls only past its edges", () => {
    // down to line 15: scrolled just far enough, the selected line is the last one shown
    const [top] = rowWindow(30, 15, 10);
    assert.deepEqual(rowWindow(30, 14, 10, top), [8, 16], "up again: the list stays");
    assert.deepEqual(rowWindow(30, 8, 10, top), [8, 16], "up to the first line shown: it still stays");
    assert.deepEqual(rowWindow(30, 7, 10, top), [7, 15], "past the top: one line up");
    assert.deepEqual(rowWindow(30, 16, 10, top), [9, 17], "past the bottom: one line down");
    assert.deepEqual(rowWindow(12, 11, 10, 8), [3, 12], "fewer lines than before: no empty room at the end");
  });

  it("tab goes to the next line that waits for you, round the end, also to a folded feature that has one", () => {
    const tickets = [ticket("a", "01", "One"), ticket("a", "02", "Two")];
    const runs = [run("w", "waiting", { inputs: { ticket: tickets[1]!.path } })];
    const rows = buildRows(input({ tickets, runs }));
    assert.equal(nextWanting(rows, 0), 2);
    assert.equal(nextWanting(rows, 2), 2, "only itself");
    const folded = buildRows(input({ tickets, runs, folds: new Map([["a", true]]) }));
    assert.deepEqual(ids(folded), ["feature:a"]);
    assert.equal(nextWanting(folded, 0), 0);
    assert.match(plain(renderList({ runs, repoLabel: "r", demo: false, filter: "", filterActive: false, rows: folded, selected: 0, now: 0, keys: "" }, 100, 6)), /▶▸ a {2}2 open · 0 done · 1 waiting/);
  });
});

describe("the banner", () => {
  const head = { runs: [], repoLabel: "~/aoc", demo: false, filter: "", filterActive: false };
  it("is the list's title on a terminal with room for it, the run counts beside it, the repo and the search below", () => {
    const lines = listHeader(head, 100, 30).map((l) => stripTerminalSequences(l));
    assert.equal(lines.length, 4);
    assert.match(lines[0]!, new RegExp(`^ ${BANNER[0]} +0 running · 0 waiting · \\$0\\.00 $`));
    assert.equal(lines[1]!.trimEnd(), ` ${BANNER[1]}`);
    assert.equal(lines[2]!.trimEnd(), ` ${BANNER[2]!.trimEnd()}`);
    assert.equal(lines[3]!.trimEnd(), " ~/aoc   / search");
    assert.ok(lines.every((l) => l.length === 100));
    const typing = stripTerminalSequences(listHeader({ ...head, filter: "day 1", filterActive: true }, 100, 30)[3]!);
    assert.match(typing, /^ ~\/aoc {3}\/ day 1/);
    // a long repo path is cut, not what is typed
    const long = stripTerminalSequences(listHeader({ ...head, repoLabel: `~/${"deep/".repeat(20)}repo`, filter: "day 12 corporate", filterActive: true }, 80, 30)[3]!);
    assert.match(long, /^ ~\/deep\/.*… {2} \/ day 12 corporate /);
    assert.equal(long.length, 80);
  });

  it("gives way to the two-line header on a narrow or low terminal", () => {
    for (const [w, h] of [[71, 30], [100, 23]] as const) {
      const lines = listHeader(head, w, h).map((l) => stripTerminalSequences(l));
      assert.equal(lines.length, 2, `${w}×${h}`);
      assert.match(lines[0]!, /^ ◆ agent-fab {2}~\/aoc/);
    }
  });

  it("shows the version in the large and the small layout, and drops it first on a narrow screen", () => {
    const versioned = { ...head, version: "0.19.1 (af1455b)", models: { state: "checking" as const } };
    const large = listHeader(versioned, 100, 30).map((l) => stripTerminalSequences(l));
    assert.match(large[3]!, /^ ~\/aoc {2}◌ checking models … {2}0\.19\.1 \(af1455b\) {3}\/ search/);
    const small = listHeader(versioned, 100, 20).map((l) => stripTerminalSequences(l));
    assert.match(small[0]!, /^ ◆ agent-fab {2}~\/aoc {2}◌ checking models … {2}0\.19\.1 \(af1455b\) +0 running · 0 waiting · \$0\.00/);
    const narrow = listHeader(versioned, 71, 30).map((l) => stripTerminalSequences(l));
    assert.match(narrow[0]!, /^ ◆ agent-fab {2}~\/aoc {2}◌ checking models … +0 running · 0 waiting · \$0\.00/);
    assert.doesNotMatch(narrow[0]!, /0\.19\.1/, "the version gives way before repo, counts and the model check");
  });

  it("passes the package's version to the board's header", () => {
    const app = new BoardApp({
      manager: { list: () => [], repo: "/tmp/r", sandbox: "none", models: { state: "ok", models: [], at: 0 }, unreadableRuns: () => [] } as unknown as Board,
      tui: { requestRender() {} },
      terminal: { rows: 30, columns: 100 },
      demo: true,
      onQuit: () => {},
    });
    const header = app.render(100).map((l) => stripTerminalSequences(l)).join("\n");
    assert.ok(header.includes(formatVersion(CURRENT.version, CURRENT.commit)), "the board's header shows its version");
  });
});

describe("zebra lines", () => {
  it("keep a background through the colors inside a line", () => {
    const line = withBg("a\u001b[32mgreen\u001b[0m b", STRIPE_BG);
    assert.equal(line, `\u001b[${STRIPE_BG}ma\u001b[32mgreen\u001b[0m\u001b[${STRIPE_BG}m b\u001b[0m`);
    assert.equal(stripTerminalSequences(line), "agreen b");
  });

  it("stripe every other ticket line, counted afresh below each feature and done line, and light the selected one", () => {
    const tickets = ["01", "02", "03", "04"].map((n) => ticket("aoc", n, `T${n}`)).concat([ticket("web", "01", "W1"), ticket("web", "02", "W2")]);
    const rows = buildRows(input({ tickets }));
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["feature", "ticket", "ticket", "ticket", "ticket", "feature", "ticket", "ticket"],
    );
    assert.deepEqual(zebraStripes(rows), [false, false, true, false, true, false, false, true]);

    const model = { runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 1, now: 0, keys: "" };
    const lines = renderList(model, 100, 16).slice(3, 11);
    const bg = (l: string) => (l.startsWith(`\u001b[${SELECTED_BG}m`) ? "sel" : l.startsWith(`\u001b[${STRIPE_BG}m`) ? "stripe" : "-");
    assert.deepEqual(lines.map(bg), ["-", "sel", "stripe", "-", "stripe", "-", "-", "stripe"]);
    assert.ok(!renderList({ ...model, zebra: false }, 100, 16).some((l) => l.includes("\u001b[48;5;")), "zebra off: no background at all");
  });
});

describe("ticket times", () => {
  it("show when a ticket merged in the pass started and how long it took, and the pass's mean on its head line", () => {
    const now = Date.parse("2026-12-14T22:00:00");
    const at = (hh: number, mm: number) => Date.parse(`2026-12-14T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`);
    const tickets = [ticket("aoc", "01", "Not Quite Lisp"), ticket("aoc", "02", "No Math"), ticket("aoc", "03", "Houses")];
    const p = pass({
      maxTickets: 3,
      deadline: at(23, 30),
      tickets: [
        { id: "aoc/01", number: "01", title: "Not Quite Lisp", path: "", result: "merged", startedAt: at(21, 24), endedAt: at(21, 30) },
        { id: "aoc/02", number: "02", title: "No Math", path: "", result: "merged", startedAt: at(21, 30), endedAt: at(21, 40) },
      ],
    });
    const rows = buildRows(input({ tickets, passes: [p] }));
    const lines = plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now, keys: "" }, 120, 14));
    assert.match(lines, /⟳ autopilot p1 · 2 of 3 merged · ⌀ 8m 00s · 1h 30m left/);
    assert.match(plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now: at(23, 31), keys: "" }, 120, 14)), /⌀ 8m 00s · time up/, "past its time, while its last ticket finishes");
    assert.match(lines, /◆ {2}21:24 {2}01 {2}Not Quite Lisp +merged in pass p1 +6m 00s/);
    assert.match(lines, /◆ {2}21:30 {2}02 {2}No Math +merged in pass p1 +10m 00s/);
    const old = buildRows(input({ tickets, passes: [pass({ tickets: [{ id: "aoc/01", number: "01", title: "Not Quite Lisp", path: "", result: "merged" }] })] }));
    const before = plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows: old, selected: 0, now, keys: "" }, 120, 14));
    assert.match(before, /◆ {9}01 {2}Not Quite Lisp +merged in pass p1\n/, "an older pass: no times");
    assert.doesNotMatch(before, /⌀/);

    // taken over: the tickets are done in the checkout, and the pass the board still knows keeps their times
    const resolved = tickets.map((t) => (t.number === "03" ? t : { ...t, status: "resolved" }));
    const after = buildRows(input({ tickets: resolved, allDone: true, passes: [{ ...p, status: "finished", closed: "merged" }] }));
    const taken = plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows: after, selected: 0, now, keys: "" }, 120, 14));
    assert.match(taken, /✓ {2}21:24 {2}01 {2}Not Quite Lisp +resolved +6m 00s/);

    // the run to look back at: the one the pass merged, also while its pull request is open; not one of a discarded pass
    const withRun = { ...p, status: "finished" as const, tickets: p.tickets.map((t) => ({ ...t, run: `r${t.number}` })) };
    const pastRun = (path: string, id?: string) => ({ id: id ?? `last of ${path.slice(-7, -5)}`, startedAt: 0, workedMs: 0, stats: { tokens: 0, cost: 0 } });
    const past = (closed: AutoPass["closed"], all = tickets) =>
      buildRows(input({ tickets: all, allDone: true, pastRun, passes: [{ ...withRun, ...(closed ? { closed } : {}) }] })).flatMap((r) => (r.kind === "ticket" ? [`${r.ticket.number} ${r.past?.id ?? "-"}${r.inPass ? " timed" : ""}`] : []));
    assert.deepEqual(past(undefined), ["01 r01 timed", "02 r02 timed", "03 -"]);
    assert.deepEqual(past("delivered"), ["01 r01 timed", "02 r02 timed", "03 -"]);
    assert.deepEqual(past("discarded"), ["01 -", "02 -", "03 -"], "open again, as if it had not run");
    assert.deepEqual(past("discarded", resolved), ["03 -", "01 last of 01", "02 last of 02"], "done otherwise since");
  });
});

describe("done tickets", () => {
  const now = Date.parse("2026-12-16T14:00:00");
  const tickets = [done("aoc", "01", "Lisp"), done("aoc", "02", "Math"), done("aoc", "03", "By hand"), ticket("aoc", "04", "Houses")];
  const runs: Record<string, { id: string; startedAt: number; workedMs: number; stats: { tokens: number; cost: number } }> = {
    "01": { id: "aaa111", startedAt: Date.parse("2026-12-14T22:13:00"), workedMs: 300_000, stats: { tokens: 407_000, cost: 0.5 } },
    "02": { id: "bbb222", startedAt: Date.parse("2026-12-16T13:42:00"), workedMs: 100_000, stats: { tokens: 1_593_000, cost: 1 } },
  };
  const show = (width: number, allDone: boolean, over: Partial<ListInput> = {}) => {
    const rows = buildRows(input({ tickets, allDone, pastRun: (path) => runs[path.match(/(\d+)-x/)![1]!], ...over }));
    return plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now, keys: "" }, width, 16));
  };

  it("show when their run started, how long it worked, what it used and its id", () => {
    const lines = show(140, true);
    assert.match(lines, /✓ {2}Dec 14 01 {2}Lisp +resolved +5m 00s {3}407k {3}\$0\.50 #aaa111\n/);
    assert.match(lines, /✓ {2}13:42 {2}02 {2}Math +resolved +1m 40s {3}1\.6M {3}\$1\.00 #bbb222\n/);
    assert.match(lines, /✓ {9}03 {2}By hand +resolved\n/, "no run: nothing");
  });

  it("are summed up on their line, also while folded, as far as it has room", () => {
    for (const shown of [true, false]) assert.match(show(140, shown), /✓ +3 done · ⌀ 3m 20s · 2\.0M tok · \$1\.50 +t (hide|show)\n/);
    assert.match(show(45, false), /✓ +3 done · ⌀ 3m 20s +t show\n/);
    assert.match(show(140, false, { pastRun: () => undefined }), /✓ +3 done +t show\n/);
    for (const width of [30, 45, 60, 80, 100, 110]) for (const line of show(width, true).split("\n")) assert.ok(line.length <= width, `${width}: ${line}`);
  });

  it("take the same time while their pass is open and afterwards: what the run worked, without interruptions", () => {
    const entry = { id: "aoc/01", number: "01", title: "", path: "", result: "merged" as const, run: "aaa111", startedAt: now - 7 * 3_600_000, endedAt: now };
    const took = (over: object, status: string) => {
      const p = pass({ deadline: now + 1, tickets: [{ ...entry, ...over }], ...(status === "resolved" ? { status: "finished", closed: "merged" } : {}) });
      return show(140, true, { tickets: [ticket("aoc", "01", "Lisp", { status })], passes: [p], folds: new Map([["aoc", false]]) });
    };
    for (const status of ["ready-for-agent", "resolved"]) {
      assert.match(took({ workedMs: 300_000 }, status), /07:00 {2}01 {2}Lisp .* 5m 00s .*#aaa111/, status);
      assert.match(took({}, status), /07:00 {2}01 {2}Lisp .* 5m 00s .*#aaa111/, `${status}, a pass that did not keep it: from the run's file`);
    }
    assert.match(took({ workedMs: 300_000 }, "ready-for-agent"), /⌀ 5m 00s/);
  });

  it("show the last run when a later one than the pass's did the ticket again", () => {
    const entry = { id: "aoc/01", number: "01", title: "", path: "", result: "merged" as const, run: "old000", startedAt: 0, endedAt: 60_000, workedMs: 60_000, stats: { tokens: 9_000, cost: 0 } };
    const lines = show(140, true, { passes: [pass({ status: "finished", closed: "merged", tickets: [entry] })] });
    assert.match(lines, /Dec 14 01 {2}Lisp +resolved +5m 00s {3}407k .*#aaa111/);
  });
});

describe("tokens and costs", () => {
  const merged = (number: string, stats?: { tokens: number; cost: number }) =>
    ({ id: `aoc/${number}`, number, title: "", path: "", result: "merged", startedAt: 0, endedAt: 60_000, ...(stats ? { stats } : {}) }) as const;
  const tickets = [ticket("aoc", "01", "Lisp"), ticket("aoc", "02", "Math"), ticket("aoc", "03", "Houses")];
  const show = (p: AutoPass, stats: { tokens: number; cost: number }, width: number) => {
    const rows = buildRows(input({ tickets, passes: [p], runs: [run("r3", "running", { stats, inputs: { ticket: tickets[2]!.path } })] }));
    return plain(renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now: 5_000, keys: "" }, width, 14));
  };

  it("stand on the ticket's line and, summed up, on the pass's; without any cost there is no COST column", () => {
    const own = pass({ deadline: 3_605_000, tickets: [merged("01", { tokens: 460_974, cost: 0 }), merged("02", { tokens: 1_200_000, cost: 0 })] });
    const lines = show(own, { tokens: 0, cost: 0 }, 140);
    assert.match(lines, /ELAPSED TOKENS RUN/);
    assert.doesNotMatch(lines, /COST/);
    assert.match(lines, /2 of 4 merged · ⌀ 1m 00s · 1\.7M tok · 1h 00m left/);
    assert.match(lines, /01 {2}Lisp +merged in pass p1 +1m 00s {3}461k\n/);
    assert.match(lines, /02 {2}Math +merged in pass p1 +1m 00s {3}1\.2M\n/);
    assert.match(lines, /03 {2}Houses +\S implement +5s {8}#r3/, "nothing reported yet: no 0");

    const priced = pass({ deadline: 3_605_000, tickets: [merged("01", { tokens: 460_974, cost: 1.234 }), merged("02", { tokens: 9_000, cost: 0 })] });
    const costs = show(priced, { tokens: 12_000, cost: 0.5 }, 140);
    assert.match(costs, /ELAPSED TOKENS {4}COST RUN/);
    assert.match(costs, /· 470k tok · \$1\.23 · 1h 00m left/);
    assert.match(costs, /01 {2}Lisp .* 1m 00s {3}461k {3}\$1\.23\n/);
    assert.match(costs, /02 {2}Math .* 1m 00s {5}9k {7}\?\n/, "tokens without a price");
    assert.match(costs, /03 {2}Houses +\S implement +5s {4}12k {3}\$0\.50 #r3/, "a column of its own: not in STATUS too");
  });

  it("give way on a narrower terminal: first the cost, then the tokens, which a running line then tells in STATUS", () => {
    const p = pass({ deadline: 3_605_000, tickets: [merged("01", { tokens: 460_974, cost: 1.234 })] });
    const at = (width: number) => show(p, { tokens: 12_000, cost: 0.5 }, width);
    assert.match(at(109), /ELAPSED TOKENS RUN/);
    const small = at(80);
    assert.match(small, /ELAPSED RUN/);
    assert.match(small, /implement · 12k tok/);
    assert.match(small, /aoc {2}3 open · 0 done .*⌀ 1m 00s · 1h 00m left/, "the head line drops the sum before its counts");
    assert.doesNotMatch(show(p, { tokens: 0, cost: 0 }, 80), /0 tok/);
    for (const width of [80, 99, 100, 109, 110, 140]) {
      for (const line of at(width).split("\n")) assert.ok(line.length <= width, `${width}: ${line}`);
    }
  });
});

describe("a run that failed on a model error", () => {
  it("offers r, and its line and details say it can be resumed", () => {
    const failed = run("m1", "failed", { error: "Model call failed: 429 Too Many Requests", modelError: true });
    const rows = buildRows(input({ runs: [failed] }));
    const row = rows.find((r) => r.kind === "run")!;
    const keys = listKeys(row, { hasAutopilot: false, daemon: false, onBoard: () => true });
    assert.match(keys, /r resume #m1/);
    const screen = plain(
      renderList(
        { runs: [failed], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: rows.indexOf(row), now: 10_000, keys },
        110,
        10,
      ),
    );
    assert.match(screen, /r resume #m1/);
    assert.match(plain([rowDetail(row)]), /429 Too Many Requests — resume with r/);
  });
});

describe("an autopilot pass waiting after a model error", () => {
  it("shows the error and the time of the next try on the pass line and in its details", () => {
    const at = Date.parse("2026-12-14T20:05:00Z");
    const p = pass({
      deadline: Date.parse("2026-12-14T22:00:00Z"),
      retry: { error: "Model call failed: 403 Forbidden", at, failures: 1, resumes: 0 },
    });
    const rows = buildRows(input({ tickets: [ticket("aoc", "01", "One")], passes: [p] }));
    const screen = plain(
      renderList({ runs: [], repoLabel: "r", demo: false, filter: "", filterActive: false, rows, selected: 0, now: at - 60_000, keys: "" }, 200, 12),
    );
    assert.match(screen, /waiting after a model error: Model call failed: 403 Forbidden · next try \d\d:\d\d/);
    assert.match(
      stripTerminalSequences(rowDetail(rows[0], at - 60_000)),
      /waiting: Model call failed: 403 Forbidden · next try \d\d:\d\d/,
    );
  });
});

describe("the detail line and the ticker", () => {
  it("say what the selected line holds beyond its columns, and what happened last", () => {
    const t15 = ticket("aoc", "15", "Science for Hungry People", { blockedBy: ["14"], criteria: { done: 1, total: 3 } });
    const asking = run("r7", "waiting", {
      title: "07: Stocking",
      pending: { id: "q", kind: "gate", nodeId: "plan", title: "Accept plan?", options: [], freeform: false, createdAt: 5_000 },
      history: [{ nodeId: "plan", type: "human", label: "plan", visit: 1, status: "running", startedAt: 5_000 }],
      createdAt: 1_000,
    });
    const rows = buildRows(input({ tickets: [t15], runs: [asking], passes: [pass({ only: ["aoc/15"], startedAt: 2_000 })] }));
    const text = (row: ListRow | undefined) => stripTerminalSequences(rowDetail(row));
    assert.match(text(rows.find((r) => r.kind === "feature")), /^pass p1 · auto\/aoc-x ← main · started \d\d:\d\d · until \d\d:\d\d · only 15$/);
    assert.equal(text(rows.find((r) => r.id === "aoc/15")), "15 Science for Hungry People · after 14 · criteria 1/3 · ready-for-agent · .scratch/aoc/issues/15-x.md");
    assert.match(text(rows.find((r) => r.kind === "run")), /^#r7 · implement-ticket · \? Accept plan\? · run-r7 ← main · 07: Stocking$/);
    const budgeted = run("r8", "running", { createdAt: 0, versions: [{ n: 2, tag: "t", commit: "c", at: 0 }], budgetMs: 720_000, diff: { files: 2, added: 120, removed: 8 } } as unknown as Partial<RunState>);
    assert.match(stripTerminalSequences(rowDetail({ kind: "run", id: "run:r8", run: budgeted }, 180_000)), /^#r8 · .*v2 · ⏱12m · run-r8 ← main · \+120 -8 ·/, "the last version, the time left and the changed lines");
    const modelled = run("r9", "succeeded", { agent: "pi", model: "prov/latest" });
    assert.match(text({ kind: "run", id: "run:r9", run: modelled }), /· pi prov\/latest ·/, "the line shows the latest model");
    const longModel = "my-lan-server-DeepSeek-V4.1-Flash-1214/DeepSeek-V4.1-Flash-1214";
    const longNamed = run("r10", "succeeded", { agent: "pi", model: longModel });
    assert.ok(text({ kind: "run", id: "run:r10", run: longNamed }).includes(`pi ${longModel}`), "the detail line keeps the full model name");
    assert.match(stripTerminalSequences(lastEvent([asking], [pass({ startedAt: 2_000 })], 10_000)), /^\d\d:\d\d {2}#r7 07: Stocking asks: Accept plan\?$/);
    assert.equal(lastEvent([], [], 0), "");
    assert.match(stripTerminalSequences(lastEvent([asking], [], 2 * 86_400_000)), /^(Jan 1|Dec 31) {2}#r7/, "a day ago: the day, not the time");
  });
});

describe("the list in the app", () => {
  it("names unreadable run files when it opens", () => {
    const manager = {
      repo: "/tmp/r",
      list: () => [],
      get: () => undefined,
      listWorkflows: () => [],
      unreadableRuns: () => [{ file: "broken.json", error: "Unexpected end of JSON input" }],
    } as unknown as Board;
    const backlog = { all: () => [], get: () => undefined, refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} }, terminal: { rows: 30, columns: 120 }, demo: false, onQuit: () => {} });
    const text = plain(app.render(120));
    assert.match(text, /✗ Could not read run file: broken\.json \(Unexpected end of JSON input\)/);
  });

  function setup(status: AutoPass["status"] = "stopped", more = 0) {
    const tickets = [ticket("aoc", "13", "Knights"), ticket("aoc", "14", "Reindeer"), ticket("calc", "01", "Add")];
    for (let i = 2; i < 2 + more; i++) tickets.push(ticket("calc", String(i).padStart(2, "0"), `Step ${i}`));
    const runs = [run("r13", status === "running" ? "running" : "cancelled", { inputs: { ticket: tickets[0]!.path } })];
    const stopped = pass({ status, reason: status === "running" ? undefined : "stopped by you", current: "r13", tickets: [{ id: "aoc/13", number: "13", title: "Knights", path: tickets[0]!.path, result: "running", run: "r13" }] });
    const calls: string[] = [];
    let passes: AutoPass[] = [stopped];
    const manager = {
      repo: "/tmp/r",
      list: () => runs,
      get: (id: string) => {
        const state = runs.find((r) => r.id === id);
        return state ? { state, log: [] } : undefined;
      },
      listWorkflows: () => [],
      discard: async (id: string) => {
        calls.push(`discard ${id}`);
        runs.splice(runs.findIndex((r) => r.id === id), 1);
      },
      autopilot: {
        passes: () => passes,
        preview: async (feature: string, options?: { tickets?: string[] }) => {
          calls.push(`preview ${feature}${options?.tickets ? ` ${options.tickets.join(",")}` : ""}`);
          return { feature, from: "main", maxTickets: 10, hours: 8, order: [{ id: "calc/01", number: "01", title: "Add" }], skipped: [] };
        },
        start: async () => assert.fail("not asked"),
        act: async (action: string, id: string) => {
          calls.push(`${action} ${id}`);
          passes = [{ ...stopped, closed: "discarded" }];
          return passes[0]!;
        },
      },
    } as unknown as Board;
    const backlog = { all: () => tickets, get: (id: string) => tickets.find((t) => t.id === id), refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} }, terminal: { rows: 30, columns: 120 }, demo: false, onQuit: () => {} });
    const screen = () => plain(app.render(120));
    return { app, screen, calls, tickets };
  }

  it("moves over lines, opens a ticket and comes back to its line", () => {
    const { app, screen } = setup();
    assert.match(screen(), /▶▾ aoc/);
    assert.equal((app as unknown as { selectedId?: string }).selectedId, undefined, "the top, not held on to: lines may come above it");
    app.handleInput("j");
    app.handleInput("j");
    assert.match(screen(), /▶ ○ +14 {2}Reindeer/);
    app.handleInput("\r");
    assert.match(screen(), /Reindeer/);
    assert.equal((app as unknown as { view: { kind: string } }).view.kind, "ticket");
    app.handleInput("\x1b");
    assert.match(screen(), /▶ ○ +14 {2}Reindeer/, "back on the same line");
  });

  it("scrolls only when the selected line would leave the screen, not back with it", () => {
    const { app, screen } = setup("stopped", 40);
    const above = () => screen().match(/↑ (\d+) more/)?.[1];
    for (let i = 0; i < 30; i++) app.handleInput("j");
    const scrolled = above();
    assert.ok(scrolled !== undefined, "down past the bottom: the list scrolled");
    for (let i = 0; i < 5; i++) app.handleInput("k");
    assert.equal(above(), scrolled, "up a few lines: the list stays");
    for (let i = 0; i < 30; i++) app.handleInput("k");
    assert.equal(above(), undefined, "up past the top: it scrolls back");
  });

  it("always leaves a line selected when the selected one goes: the one now in its place, else the last", () => {
    const { app, screen, tickets } = setup();
    app.handleInput("j");
    app.handleInput("j");
    assert.match(screen(), /▶ ○ +14 {2}Reindeer/);
    tickets.splice(1, 1);
    assert.match(screen(), /▶▾ calc/, "the line that moved up");
    app.handleInput("j");
    assert.match(screen(), /▶ ○ +01 {2}Add/);
    tickets.splice(1, 1);
    assert.match(screen(), /▶ \S .*13 {2}Knights/, "the last line");
    app.handleInput("j");
    assert.match(screen(), /▶ \S .*13 {2}Knights/, "nothing below");
    for (const key of ["h", "l", "\x1b[C", "\x1b[D"]) app.handleInput(key);
    assert.match(screen(), /▶ \S .*13 {2}Knights/, "the kanban board's keys do nothing");
  });

  it("folds a feature with space, and s on a feature's line shows the autopilot plan over it", async () => {
    const { app, screen, calls } = setup();
    for (let i = 0; i < 3; i++) app.handleInput("j");
    assert.match(screen(), /▶▾ calc/);
    assert.match(screen(), /01 {2}Add/);
    app.handleInput(" ");
    assert.match(screen(), /▶▸ calc/);
    assert.doesNotMatch(screen(), /01 {2}Add/);
    app.handleInput("s");
    for (let i = 0; i < 50 && !calls.includes("preview calc"); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ["preview calc"]);
  });

  it("checks tickets with space and starts the autopilot over just those, in one feature", async () => {
    const { app, screen, calls } = setup();
    const state = app as unknown as { message?: { text: string } };
    const message = () => {
      const text = state.message?.text ?? "";
      state.message = undefined;
      return text;
    };
    app.handleInput("j");
    app.handleInput(" ");
    assert.match(message(), /Ticket 13 has run r13 \(cancelled\) of its own: a pass would skip it/);
    app.handleInput("j");
    assert.match(screen(), /s start {2}space check/);
    app.handleInput(" ");
    assert.match(screen(), /▾ aoc {2}2 open · 0 done · 1 checked/);
    assert.match(screen(), /▶ ☑ +14 {2}Reindeer/);
    assert.match(screen(), /space uncheck {2}s autopilot over 1 checked {2}esc clear checks/);
    assert.doesNotMatch(screen(), /s start/, "s goes to the checked tickets now");

    app.handleInput("j");
    app.handleInput("j");
    assert.match(screen(), /▶ ○ +01 {2}Add/, "no box: nothing checked in calc");
    app.handleInput(" ");
    app.handleInput("s");
    assert.match(message(), /Checked tickets in aoc, calc: a pass goes over one feature/);
    app.handleInput(" ");
    assert.match(screen(), /▶ ○ +01 {2}Add/, "unchecked: no box, nothing checked in calc");
    app.handleInput("s");
    for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ["preview aoc aoc/14"]);
    app.handleInput("\x1b");
    app.handleInput("\x1b");
    assert.doesNotMatch(screen(), /☑/);
  });

  it("neither starts nor checks a ticket a running pass takes in turn", () => {
    const { app, screen } = setup("running");
    const state = app as unknown as { message?: { text: string } };
    const message = () => state.message?.text ?? "";
    app.handleInput("j");
    app.handleInput("j");
    assert.match(screen(), /▶ › +14 {2}Reindeer +next/);
    assert.doesNotMatch(screen(), /s start|space check/);
    app.handleInput("s");
    assert.match(message(), /Ticket 14 is planned in running autopilot pass p1, which runs it in turn: stop the pass/);
    assert.match(screen(), /✗ Ticket 14 is planned/, "in the ticker line");
    assert.match(screen(), /⏎ ticket {2}tab next for you/, "the keys stay");
    state.message = undefined;
    app.handleInput(" ");
    assert.match(message(), /Ticket 14 is next in the running autopilot pass/);
  });

  it("d on a stopped pass whose run is still there discards both, after naming both", async () => {
    const { app, screen, calls } = setup();
    assert.match(screen(), /d discard pass and #r13/);
    app.handleInput("d");
    assert.match(screen(), /Run r13 \(run r13, cancelled\) goes too/);
    app.handleInput("y");
    for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ["discard r13", "discard p1"]);
    assert.doesNotMatch(screen(), /autopilot p1/);
  });

  it("d on a ticket's line discards its run, not the pass", () => {
    const { app, screen } = setup();
    app.handleInput("j");
    assert.match(screen(), /d discard #r13/);
    app.handleInput("d");
    assert.match(screen(), /Discard run r13\?/);
  });
});
