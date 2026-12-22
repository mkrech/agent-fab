// The board on OpenTUI's test renderer, over runs and tickets in memory: what is on the screen and
// what keys, mouse and pasted text do. Needs Node's FFI, as the board does (npm test); the board's own logic is tested in
// test/*.test.ts without a screen.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { TextAttributes } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { writeFileSync } from "node:fs";
import type { AutoPass } from "../../src/board/auto.ts";
import type { Backlog, Ticket } from "../../src/board/backlog.ts";
import { type Board, splitCommandEntry } from "../../src/board/board.ts";
import type { LogEntry, PendingQuestion, RunState } from "../../src/engine/types.ts";
import { DiffPane } from "../../src/ui/diff-pane.ts";
import { LogPane } from "../../src/ui/log-pane.ts";
import { dataOf, mountScreen } from "../../src/ui/screen.ts";
import { splitDiff } from "../../src/ui/text.ts";
import { syntaxStyle } from "../../src/ui/theme.ts";

const DIFF = ` src/a.ts | 2 +-
 2 files changed, 1 insertion(+), 1 deletion(-)

diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 // sum of two numbers
-export const sum = (a: number, b: number) => a - b;
+export const sum = (a: number, b: number) => a + b;
 export const name = "calc";
diff --git a/b.bin b/b.bin
new file mode 100644
index 000..333
Binary files /dev/null and b/b.bin differ
diff --git a/old.txt b/old.txt
deleted file mode 100644
index 444..000
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
--- not a header
-gone
`;

const run = (id: string, extra: Partial<RunState> = {}) =>
  ({
    id, title: `Ticket ${id}`, repoName: "app", status: "running", currentNode: "implement", currentType: "agent", inputs: {}, context: {}, visits: {}, history: [], stats: { tokens: 0, cost: 0 },
    branch: `fab/${id}`, baseBranch: "main", workflowName: "implement-ticket", workflowPath: "x.dot", worktree: "/w", createdAt: Date.now() - 65_000, updatedAt: 1, ...extra,
  }) as unknown as RunState;
const entry = (kind: LogEntry["kind"], text: string, t = 1, nodeId = "implement"): LogEntry => ({ t, nodeId, kind, text });
const gate: PendingQuestion = {
  id: "q1", kind: "gate", nodeId: "plan", title: "Accept plan?", details: "# The plan\n\n- step one", detailsFormat: "markdown", freeform: true, createdAt: 2,
  options: [{ key: "A", text: "Accept", value: "accept" }, { key: "R", text: "Revise", value: "revise" }],
};
const ticket = (number: string, title: string, extra: Partial<Ticket> = {}): Ticket => {
  const feature = extra.feature ?? "limits";
  return { id: `${feature}/${number}`, feature, number, title, status: "ready-for-agent", blockedBy: [], openBlockers: [], state: "ready", criteria: { done: 0, total: 2 }, path: `.scratch/${feature}/issues/${number}.md`, text: `# ${number}: ${title}\n\nWhat **${title}** means`, uncommitted: false, warnings: [], ...extra };
};
const TICKETS = [
  ticket("02", "Rate limit middleware"),
  ticket("03", "Retry-After header", { state: "blocked", blockedBy: ["02"], openBlockers: ["02"] }),
  ticket("05", "Admin page", { status: "needs-triage", state: "waiting" }),
  ticket("06", "Document the limits", { state: "blocked", blockedBy: ["03"], openBlockers: ["03"] }),
];

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

interface Setup {
  runs?: RunState[];
  logs?: Record<string, LogEntry[]>;
  tickets?: Ticket[];
  passes?: AutoPass[];
  width?: number;
  height?: number;
  diff?: string;
}

async function mount({ runs = [], logs = {}, tickets = [], passes = [], width = 120, height = 32, diff = DIFF }: Setup) {
  const calls: unknown[][] = [];
  const listeners = new Set<() => void>();
  const note = (name: string, result: unknown) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return result;
  };
  const board = {
    repo: "/nowhere", models: { state: "ok" }, list: () => runs, listWorkflows: () => [],
    get: (id: string) => {
      const state = runs.find((r) => r.id === id);
      return state && { state, log: logs[id] ?? [] };
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    watch: (id: string) => {
      calls.push(["watch", id]);
      return () => calls.push(["unwatch", id]);
    },
    canSteer: (id: string) => runs.find((r) => r.id === id)?.status === "running",
    answer: note("answer", true), steer: note("steer", true), cancel: note("cancel", undefined), diff: async () => diff,
    autopilot: {
      passes: () => passes,
      preview: async (feature: string, o: { tickets?: string[] }) => ({ feature, from: "main", maxTickets: 10, hours: 8, order: tickets.filter((t) => o.tickets?.includes(t.id)), skipped: [], beyond: [], ...(o.tickets ? { only: o.tickets } : {}) }),
      start: note("start", { id: "p1", branch: "auto/limits-x" }),
      act: note("act", {}),
    },
  } as unknown as Board;
  const backlog = { all: () => tickets, get: (id: string) => tickets.find((t) => t.id === id), refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
  const t = await createTestRenderer({ width, height, useKittyKeyboard: null });
  const statuses: Parameters<typeof t.renderer.setProgramStatus>[0][] = [];
  t.renderer.setProgramStatus = (status) => statuses.push(status) > 0;
  let quits = 0;
  const failures: Error[] = [];
  const marked: string[] = [];
  const screen = mountScreen(t.renderer, { manager: board, backlog, demo: false, onQuit: () => quits++, onStop: () => {}, onFail: (err) => failures.push(err), onMark: (text) => marked.push(text) });
  open.push(() => {
    screen.close();
    t.renderer.destroy();
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const frame = async () => {
    for (let i = 0; i < 4; i++) {
      await sleep(35);
      await t.renderOnce();
    }
    const text = t.captureCharFrame();
    return text;
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "enter") t.mockInput.pressEnter();
      else if (k === "esc") t.mockInput.pressEscape();
      else if (k === "tab") t.mockInput.pressTab();
      else if (k === "up" || k === "down") t.mockInput.pressArrow(k);
      else t.mockInput.pressKey(k);
      await sleep(k === "esc" ? 120 : 10);
    }
    return frame();
  };
  const click = async (text: string) => {
    const y = (await frame()).split("\n").findIndex((l) => l.includes(text));
    assert.ok(y >= 0, `on the screen: ${text}`);
    await t.mockMouse.click(30, y);
    return frame();
  };
  const shot = (name: string) => {
    if (process.env.SHOT) writeFileSync(`${process.env.SHOT}-${name}.json`, JSON.stringify(t.captureSpans()));
  };
  return { t, calls, statuses, failures, marked, backlog, frame, press, click, shot, app: screen.app, change: () => listeners.forEach((l) => l()), quits: () => quits, sent: (name: string) => calls.filter((c) => c[0] === name) };
}

describe("the list", () => {
  it("has the whole width, and ⏎ opens what is behind a line", async () => {
    const s = await mount({ runs: [run("a"), run("b", { status: "failed", error: "it broke" })], logs: { a: [entry("text", "Looking at the code")] }, tickets: TICKETS });
    const list = await s.frame();
    assert.match(list, /START +NO +TICKET +STATUS +ELAPSED TOKENS RUN/);
    assert.match(list, /⊘ +03 +Retry-After header +waits for 02/);
    assert.match(list, /⟳ +\d\d:\d\d +Ticket a .*implement.* 1m 0\ds +#a/);
    s.shot("list");
    await s.click("Ticket a");
    assert.match(await s.press("enter"), /← app · Ticket a · implement[\s\S]*Looking at the code[\s\S]*steer ›/);
    assert.match(await s.press("esc"), /TICKET/);
    await s.click("Ticket b");
    assert.match(await s.press("enter"), /Worktree|it broke/, "a run that ended: its stages");
    await s.press("esc");
    await s.click("Rate limit middleware");
    assert.match(await s.press("enter"), /What Rate limit middleware means/);
    await s.press("q", "q");
    assert.equal(s.quits(), 1);
  });

  it("shows beside the list the path of a run, and below it its log, question or result", async () => {
    const stage = (nodeId: string, type: string, status: string, summary?: string) => ({ nodeId, label: nodeId, type, status, visit: 1, startedAt: 0, endedAt: 14_000, ...(summary ? { summary } : {}) });
    const history = [stage("start", "start", "succeeded"), stage("implement", "agent", "succeeded"), stage("checks", "command", "failed", "FAIL: 2 tests"), stage("fix", "agent", "succeeded"), { ...stage("checks", "command", "running"), startedAt: Date.now() - 8000, endedAt: undefined }] as unknown as RunState["history"];
    const s = await mount({
      width: 150,
      runs: [
        run("a", { title: "Limits", currentNode: "checks", currentType: "command", history, visits: { start: 1, implement: 1, checks: 2, fix: 1 } }),
        run("b", { title: "Plan it", status: "waiting", history: history.slice(0, 2), pending: { id: "q", kind: "gate", nodeId: "gate", title: "Accept the plan?", details: "## Steps\n\n1. first", detailsFormat: "markdown", options: [], freeform: false, createdAt: 1 } }),
        run("c", { title: "Broken", status: "failed", error: "checks failed", history: history.slice(0, 3), context: { "command.output": "not ok 1 - limits\nFAIL: 2 tests" } }),
      ],
      logs: { a: [entry("command", "$ npm test\nok 1", 1, "checks")] },
    });
    await s.press("v");
    const working = await s.click("Limits");
    assert.match(working, /─ Path · 5 stages · 1 loop ─/);
    assert.match(working, /✓ implement +agent +14s[\s\S]*✗ checks +cmd +14s +FAIL: 2 tests[\s\S]*✓ fix [\s\S]*checks +cmd +8s[\s\S]*─ Live · checks ─[\s\S]*\$ npm test/);
    s.shot("beside-working");
    const waiting = await s.click("Plan it");
    assert.match(waiting, /─ Question · a answer ─[\s\S]*Accept the plan\?[\s\S]*Steps[\s\S]*1\. first/);
    assert.deepEqual(s.sent("unwatch"), [["unwatch", "a"]], "no log, so it is not sent");
    s.shot("beside-waiting");
    const failed = await s.click("Broken");
    assert.match(failed, /─ Error · checks ─[\s\S]*checks failed[\s\S]*not ok 1 - limits/);
    s.shot("beside-failed");
  });

  it("selects by click, opens by a second one, moves with the wheel", async () => {
    const s = await mount({ tickets: TICKETS });
    assert.match(await s.click("Retry-After"), /▶.*03 +Retry-After/);
    await s.t.mockMouse.scroll(30, 10, "down");
    assert.match(await s.frame(), /▶.*05 +Admin page/);
    assert.match(await s.click("Admin page"), /What Admin page means/);
  });

  it("puts the details beside the list with v", async () => {
    const s = await mount({ runs: [run("a")], logs: { a: [entry("text", "First **log**")] }, tickets: TICKETS, width: 150 });
    const limits = await s.press("v");
    assert.match(limits, /limits +4 open/);
    assert.match(limits, /The autopilot would run 3 tickets/);
    assert.match(limits, /1 +02 +Rate limit middleware/);
    const log = await s.click("Ticket a");
    assert.match(log, /▶.*Ticket a.*│/);
    assert.match(log, /│ +First log/);
    assert.match(log, /─ Path · 0 stages ─+[\s\S]*─ Live · implement ─+[\s\S]*First log/);
    assert.match(log, /v split .*q detach/, "the keys have the whole width");
    s.shot("split");
    assert.deepEqual(s.sent("watch"), [["watch", "a"]]);
    assert.doesNotMatch(await s.press("v"), /First log/);
    assert.deepEqual(s.sent("unwatch"), [["unwatch", "a"]]);
    const narrow = await mount({ tickets: TICKETS, width: 70 });
    assert.match(await narrow.press("v"), /need 110 columns/);
  });

  it("plans the checked tickets above the keys, and starts them on y", async () => {
    const s = await mount({ tickets: TICKETS, width: 130 });
    await s.click("Retry-After");
    assert.match(await s.press(" "), /Ticket 03 waits for 02: check it too/);
    assert.match(await s.press("*"), /☑ +02[\s\S]*☑ +03[\s\S]*☑ +06/);
    s.app.handleInput("\u001b");
    assert.doesNotMatch(await s.frame(), /☑/);
    await s.press("*");
    // the message about 03 is gone after a while
    (s.app as unknown as { message?: unknown }).message = undefined;
    assert.match(await s.frame(), /autopilot would run 02 → 03 → 06/);
    const asked = await s.press("s");
    assert.match(asked, /3 chosen tickets, one after another/);
    s.shot("autopilot");
    assert.deepEqual(s.sent("start"), []);
    await s.press("y");
    assert.deepEqual(s.sent("start"), [["start", "limits", { tickets: ["limits/02", "limits/03", "limits/06"] }]]);
  });

  it("checks every ticket with *, also more than a pass takes without checks", async () => {
    const s = await mount({ tickets: Array.from({ length: 14 }, (_, i) => ticket(String(i + 1).padStart(2, "0"), `Day ${i + 1}`)) });
    await s.frame();
    assert.match(await s.press("*"), /14 checked/);
    assert.doesNotMatch(await s.press("*"), /checked/);
  });

  it("gives up with the reason when it cannot be drawn", async () => {
    const s = await mount({ tickets: TICKETS });
    s.backlog.all = () => {
      throw new Error("no backlog");
    };
    s.change();
    await s.frame();
    assert.equal(s.failures[0]?.message, "no backlog");
  });

  it("fits a small window", async () => {
    const s = await mount({ tickets: TICKETS, width: 50, height: 14 });
    const list = await s.frame();
    assert.match(list, /◆ agent-fab/);
    assert.match(list, /02 +Rate limit.* +ready/);
    s.t.resize(120, 30);
    assert.match(await s.frame(), /START +NO +TICKET/);
  });
});

describe("the live log", () => {
  it("grows in place: Markdown, tools, commands, a heading for each stage", async () => {
    const log = [entry("text", "**Plan** ready", 1, "plan"), entry("tool", "read src/limits.ts", 2), entry("tool_end", "120 lines", 3), entry("command", "$ npm test\nok 1", 4), entry("thinking", "1\n2\n3\n4\n5\n6", 5), entry("text", "Looking at", 6)];
    const s = await mount({ runs: [run("a")], logs: { a: log } });
    await s.click("Ticket a");
    const first = await s.press("enter");
    assert.match(first, /── plan ─+[\s\S]*Plan ready[\s\S]*── implement ─+[\s\S]*▸ read src\/limits\.ts\s+120 lines[\s\S]*\$ npm test\s+ok 1[\s\S]*… 2 lines of thinking[\s\S]*Looking at/);
    log[5]!.text = "Looking at the code";
    log.push(entry("error", "Network error", 7));
    s.change();
    assert.match(await s.frame(), /Looking at the code[\s\S]*Network error/);
    s.shot("log");
  });

  it("follows its end until someone scrolls up", async () => {
    const log = Array.from({ length: 80 }, (_, i) => entry("info", `line ${i + 1}`, i));
    const s = await mount({ runs: [run("a")], logs: { a: log }, width: 130 });
    await s.click("Ticket a");
    assert.match(await s.press("enter"), /line 80\b/);
    const up = await s.press("up", "up", "up");
    assert.doesNotMatch(up, /line 80\b/);
    assert.match(up, /↑3 lines/);
    log.push(entry("info", "line 81", 81));
    s.change();
    assert.doesNotMatch(await s.frame(), /line 81/);
    await s.t.mockMouse.scroll(30, 10, "up");
    assert.match(await s.frame(), /↑5 lines/, "one line for 81, one for the wheel");
    for (let i = 0; i < 5; i++) await s.t.mockMouse.scroll(30, 10, "down");
    log.push(entry("info", "line 82", 82));
    s.change();
    assert.match(await s.frame(), /line 82/, "at the end it follows again");
  });

  it("keeps the last entries of a long log, and what it drew of them", async () => {
    const t = await createTestRenderer({ width: 80, height: 20 });
    open.push(() => t.renderer.destroy());
    const pane = new LogPane(t.renderer, syntaxStyle(t.renderer));
    t.renderer.root.add(pane.box);
    const log = Array.from({ length: 3000 }, (_, i) => entry("info", `line ${i}`, i, `stage${Math.floor(i / 300)}`));
    // a cut log: there was more before
    log.unshift(entry("info", "line -1", -1, "stage0"));
    pane.update(log);
    const drawn = new Set(pane.box.content.getChildren());
    for (let i = 3000; i < 3010; i++) {
      log.push(entry("info", `line ${i}`, i, "stage12"));
      // as the daemon's client does: the oldest go
      log.shift();
      pane.update(log);
    }
    const children = pane.box.content.getChildren();
    assert.equal(children.filter((n) => !drawn.has(n)).length, 11, "ten lines and a heading are new");
    await t.renderOnce();
    assert.match(t.captureCharFrame(), /line 3009/);
  });

  it("draws split command entries like one: no extra heading, blank line or broken indent", async () => {
    const t = await createTestRenderer({ width: 80, height: 24 });
    open.push(() => t.renderer.destroy());
    const pane = new LogPane(t.renderer, syntaxStyle(t.renderer));
    t.renderer.root.add(pane.box);
    const output = `$ npm test\n${Array.from({ length: 300 }, (_, i) => `  ${String(i).padStart(4, "0")} ${"x".repeat(70)}`).join("\n")}\n\n  LAST indented line\n`;
    const chunks = splitCommandEntry(output);
    assert.ok(chunks.length > 1, "the output is long enough to split");
    pane.update([entry("command", output, 1, "checks")]);
    await t.renderOnce();
    const before = t.captureCharFrame();
    pane.update(chunks.map((text) => entry("command", text, 1, "checks")));
    await t.renderOnce();
    const after = t.captureCharFrame();
    assert.equal(after, before);
    assert.equal(pane.box.content.getChildren().length, chunks.length + 1, "one stage heading and one renderable per entry");
    assert.match(after, /  LAST indented line/);
  });

  it("shows a call with a whole script in it on one line", async () => {
    const s = await mount({ runs: [run("a")], logs: { a: [entry("tool", `bash  python3 - <<EOF\n${"print(1)\n".repeat(30)}EOF`), entry("text", "after", 2)] } });
    await s.click("Ticket a");
    assert.equal((await s.press("enter")).split("\n").filter((l) => l.includes("print(1)")).length, 1);
  });

  it("does not take marking text or another button for a click", async () => {
    const s = await mount({ tickets: TICKETS });
    const y = (await s.click("Retry-After")).split("\n").findIndex((l) => l.includes("Retry-After"));
    await s.t.mockMouse.pressDown(20, y);
    await s.t.mockMouse.moveTo(40, y);
    await s.t.mockMouse.release(40, y);
    await s.t.mockMouse.click(30, y, 2);
    assert.match(await s.frame(), /TICKET +STATUS/, "still the list");
    assert.equal(s.marked.length, 1, "what was dragged over is copied");
    assert.match(await s.click("Retry-After"), /What Retry-After header means/);
    assert.equal(s.marked.length, 1, "a click, also a quick second one, copies nothing");
    assert.equal(s.t.renderer.getSelection()?.getSelectedText() || "", "");
  });

  it("sets thinking apart: indented, dim and in italics", async () => {
    const s = await mount({ runs: [run("a")], logs: { a: [entry("thinking", "hmm, maybe"), entry("info", "started", 2)] } });
    await s.click("Ticket a");
    const lines = (await s.press("enter")).split("\n");
    const at = (text: string) => lines.find((l) => l.includes(text))!.indexOf(text);
    assert.equal(at("hmm") - at("• started"), 2);
    const span = s.t.captureSpans().lines.flatMap((l) => l.spans).find((x) => x.text.includes("hmm"))!;
    assert.equal(span.attributes & (TextAttributes.ITALIC | TextAttributes.DIM), TextAttributes.ITALIC | TextAttributes.DIM);
  });

  it("copies marked text, also while the board goes on drawing", async () => {
    const s = await mount({ runs: [run("a")], logs: { a: Array.from({ length: 20 }, (_, i) => entry("info", `entry number ${i}`, i)) } });
    await s.click("Ticket a");
    const y = (await s.press("enter")).split("\n").findIndex((l) => l.includes("number 12"));
    await s.t.mockMouse.pressDown(3, y);
    await s.t.mockMouse.moveTo(18, y);
    s.change();
    await s.frame();
    await s.t.mockMouse.release(18, y);
    assert.match(s.marked.join("|"), /^entry number 12?$/);
  });

  it("steers: typed letters and pasted text are no keys", async () => {
    const s = await mount({ runs: [run("a")] });
    await s.click("Ticket a");
    await s.press("enter");
    await s.press("x", "d", " ", "q");
    await s.t.mockInput.pasteBracketedText("use the\ncache");
    assert.match(await s.press("tab"), /follow-up › xd quse the cache/);
    await s.press("enter");
    assert.deepEqual(s.sent("steer"), [["steer", "a", "xd quse the cache", "followUp"]]);
    assert.deepEqual(s.sent("cancel"), []);
  });
});

describe("dialogs", () => {
  it("answers a gate over the list, with a pasted note", async () => {
    const s = await mount({ runs: [run("a", { status: "waiting", pending: gate })] });
    await s.press("tab");
    const asked = await s.press("a");
    assert.match(asked, /The plan[\s\S]*- step one[\s\S]*▶ \[A\] Accept[\s\S]*\[R\] Revise/);
    await s.press("r");
    await s.t.mockInput.pasteBracketedText("smaller steps");
    assert.match(await s.frame(), /▶ \[R\] Revise[\s\S]*Note: smaller steps/);
    s.shot("gate");
    assert.deepEqual(s.sent("answer"), []);
    assert.doesNotMatch(await s.press("enter"), /Revise/);
    assert.deepEqual(s.sent("answer"), [["answer", "a", { value: "revise", text: "smaller steps" }]]);
  });

  it("covers the log under it", async () => {
    const log = Array.from({ length: 60 }, (_, i) => entry("info", `${"#".repeat(100)}${i}`, i));
    const s = await mount({ runs: [run("a")], logs: { a: log } });
    await s.click("Ticket a");
    await s.press("enter");
    s.t.mockInput.pressKey("x", { ctrl: true });
    const lines = (await s.frame()).split("\n").filter((l) => /[┌│└]/.test(l));
    s.shot("over-log");
    assert.ok(lines.length >= 5);
    for (const l of lines) assert.doesNotMatch(l.slice(l.search(/[┌│└]/), l.search(/[┐│┘][^┐│┘]*$/)), /#{3}/, "nothing shows through");
  });

  it("takes no pasted text as keys: y in a confirmation, d in the list", async () => {
    const s = await mount({ runs: [run("a")] });
    await s.click("Ticket a");
    assert.match(await s.press("x"), /Cancel run a/);
    await s.t.mockInput.pasteBracketedText("y");
    await s.t.mockInput.pasteBracketedText("yes");
    assert.match(await s.frame(), /Cancel run a/);
    assert.deepEqual(s.sent("cancel"), []);
    await s.press("y");
    assert.deepEqual(s.sent("cancel"), [["cancel", "a"]]);
    await s.t.mockInput.pasteBracketedText("q");
    assert.equal(s.quits(), 0);
  });
});

describe("the diff", () => {
  it("shows every file in colours, side by side or unified", async () => {
    const s = await mount({ runs: [run("a")], width: 150 });
    await s.click("Ticket a");
    const split = await s.press("D");
    assert.match(split, /Diff fab\/a against main/);
    assert.match(split, /src\/a\.ts {2}\+1 −1/);
    assert.match(split, /a - b;.*a \+ b;/);
    assert.match(split, /b\.bin.*no lines to show/);
    assert.match(split, /old\.txt {2}\+0 −2/);
    await new Promise((r) => setTimeout(r, 600));
    await s.frame();
    s.shot("diff");
    assert.doesNotMatch(await s.press("v"), /a - b;.*a \+ b;/);
    assert.match(await s.press("q"), /TICKET/);
  });

  it("goes to the next file with n and back with p", async () => {
    const file = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => `-${name} old ${i}\n+${name} new ${i}`).join("\n")}\n`;
    const files = ["one.txt", "two.txt", "three.txt"].map(file).join("");
    const s = await mount({ runs: [run("a")], diff: ` 3 files changed\n\n${files}` });
    await s.click("Ticket a");
    /** The first line of the diff on the screen */
    const top = (screen: string) => /(\w+\.txt|3 files changed)/.exec(screen.split("\n").slice(2, 4).join("\n"))?.[1];
    assert.equal(top(await s.press("D")), "3 files changed");
    assert.equal(top(await s.press("n")), "one.txt");
    assert.equal(top(await s.press("n")), "two.txt");
    assert.equal(top(await s.press("n")), "three.txt");
    assert.equal(top(await s.press("p")), "two.txt");
    assert.equal(top(await s.press("p")), "one.txt");
    assert.equal(top(await s.press("p")), "3 files changed");

    const bare = await mount({ runs: [run("a")], diff: files });
    await bare.click("Ticket a");
    await bare.press("D");
    assert.equal(top(await bare.press("n")), "two.txt", "without an overview the first file is at the top already");
  });

  it("begins with the overview of git", async () => {
    const t = await createTestRenderer({ width: 130, height: 20 });
    open.push(() => t.renderer.destroy());
    const pane = new DiffPane(t.renderer, syntaxStyle(t.renderer), " a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n");
    t.renderer.root.add(pane.box);
    await t.renderOnce();
    assert.match(t.captureCharFrame(), /a\.ts \| 2[\s\S]*1 file changed[\s\S]*a\.ts {2}\+1 −1/);
  });

  it("shows a very long file, too", async () => {
    const lines = Array.from({ length: 7000 }, (_, i) => `-old ${i}\n+new ${i}`).join("\n");
    const t = await createTestRenderer({ width: 130, height: 20 });
    open.push(() => t.renderer.destroy());
    const pane = new DiffPane(t.renderer, syntaxStyle(t.renderer), `diff --git a/p.json b/p.json\n--- a/p.json\n+++ b/p.json\n@@ -1,7000 +1,7000 @@\n${lines}\n`);
    t.renderer.root.add(pane.box);
    await t.renderOnce();
    pane.scrollTo("end");
    await t.renderOnce();
    assert.match(t.captureCharFrame(), /old 6999.*new 6999/);
  });

  it("is split into its files", () => {
    const { head, files } = splitDiff(DIFF);
    assert.match(head, /2 files changed/);
    assert.deepEqual(files.map((f) => [f.path, f.added, f.removed, f.hunks]), [["src/a.ts", 1, 1, true], ["b.bin", 0, 0, false], ["old.txt", 0, 2, true]]);
    assert.deepEqual(splitDiff("(demo: no git)"), { head: "(demo: no git)", files: [] });
  });
});

describe("the terminal", () => {
  it("gets no escape sequence of a run", async () => {
    const esc = "\u001b";
    const s = await mount({ runs: [run("a", { title: `x${esc}[2Jy` })], logs: { a: [entry("command", `${esc}]52;c;aGk=\u0007done`), entry("text", `${esc}[31mred`)] } });
    await s.click("xy");
    const log = await s.press("enter");
    assert.match(log, /xy/);
    assert.match(log, /done[\s\S]*red/);
    assert.doesNotMatch(log, /52;c|\[31m|\[2J/);
  });

  it("is told the board's status, without control characters, and that it is over", async () => {
    const s = await mount({ runs: [run("a", { title: "Two\nlines\u001b[2J", status: "waiting", pending: gate })] });
    assert.deepEqual(s.statuses, [{ state: "blocked", app: "agent-fab", kind: "question", message: "Gate: Two lines" }]);
    open.splice(0).forEach((close) => close());
    assert.deepEqual(s.statuses.at(-1), { state: "clear" });
  });

  it("has its keys turned into the board's", () => {
    const key = (name: string, sequence: string, mods = {}) => dataOf({ name, sequence, ctrl: false, meta: false, option: false, shift: false, ...mods });
    assert.equal(key("return", "\r"), "\r");
    assert.equal(key("pagedown", "\u001b[6~"), "\u001b[6~");
    assert.equal(key("up", "\u001b[1;2A", { shift: true }), "\u001b[1;2A");
    assert.equal(key("d", "D", { shift: true }), "D");
    assert.equal(key("space", " "), " ");
    assert.equal(key("ä", "ä"), "ä");
    assert.equal(key("x", "\u0018", { ctrl: true }), "\u0018");
    assert.equal(key("b", "\u001bb", { meta: true }), "\u001b[1;3D");
    assert.equal(key("f5", "\u001b[15~"), undefined);
  });
});
