// The OpenTUI board against a Board in memory: what it shows and what its keys send.

import { afterEach, describe, expect, it } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { writeFileSync } from "node:fs";
import type { AutoPass } from "../src/board/auto.ts";
import type { Ticket } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import type { LogEntry, PendingQuestion, RunState } from "../src/engine/types.ts";
import { mountBoard } from "./board.ts";
import { clean, splitDiff } from "./text.ts";

const DIFF = ` src/a.ts | 2 +-
 b.bin    | Bin 0 -> 4 bytes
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

const run = (id: string, extra: Partial<RunState> = {}) => ({ id, title: `Ticket ${id}`, status: "running", currentNode: "implement", inputs: {}, context: {}, history: [], stats: { tokens: 0, cost: 0 }, branch: "fab/x", baseBranch: "main", workflowName: "implement-ticket", createdAt: Date.now() - 65_000, updatedAt: 1, ...extra }) as RunState;
const entry = (kind: LogEntry["kind"], text: string, t = 1): LogEntry => ({ t, nodeId: "implement", kind, text });
const gate: PendingQuestion = {
  id: "q1", kind: "gate", nodeId: "plan", title: "Accept plan?", details: "# The plan\n\n- step one", detailsFormat: "markdown", freeform: true, createdAt: 2,
  options: [{ key: "A", text: "Accept", value: "accept" }, { key: "R", text: "Revise", value: "revise" }],
};

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

const ticket = (number: string, title: string, extra: Partial<Ticket> = {}): Ticket => {
  const feature = extra.feature ?? "limits";
  return { id: `${feature}/${number}`, feature, number, title, status: "ready-for-agent", blockedBy: [], openBlockers: [], state: "ready", criteria: { done: 0, total: 2 }, path: `.scratch/${feature}/issues/${number}.md`, text: `# ${number}: ${title}\n\nWhat **${title}** means`, uncommitted: false, warnings: [], ...extra };
};

async function mount(runs: RunState[], logs: Record<string, LogEntry[]> = {}, width = 110, tickets: Ticket[] = [], passes: AutoPass[] = []) {
  const calls: unknown[][] = [];
  const listeners = new Set<() => void>();
  const board = {
    list: () => runs,
    get: (id: string) => { const state = runs.find((r) => r.id === id); return state && { state, log: logs[id] ?? [] }; },
    subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); },
    watch: (id: string) => { calls.push(["watch", id]); return () => calls.push(["unwatch", id]); },
    canSteer: (id: string) => runs.find((r) => r.id === id)?.status === "running",
    answer: async (...args: unknown[]) => { calls.push(["answer", ...args]); return true; },
    steer: async (...args: unknown[]) => { calls.push(["steer", ...args]); return true; },
    diff: async () => DIFF,
    repo: "/repo",
    models: { state: "ok" },
    autopilot: {
      passes: () => passes,
      preview: async (feature: string, o: { tickets?: string[] }) => {
        calls.push(["preview", feature, o]);
        const order = tickets.filter((t) => o.tickets?.includes(t.id) ?? t.state === "ready").map(({ id, number, title }) => ({ id, number, title }));
        return { feature, from: "main", maxTickets: 10, hours: 8, order, skipped: [], beyond: [], ...(o.tickets ? { only: o.tickets } : {}) };
      },
      start: async (...args: unknown[]) => { calls.push(["start", ...args]); return { id: "p1", branch: "auto/limits-x" }; },
    },
  } as unknown as Board;
  const t = await createTestRenderer({ width, height: 32 });
  open.push(() => t.renderer.destroy());
  let quits = 0;
  mountBoard(t.renderer, board, { onQuit: () => quits++, backlog: { all: () => tickets, refreshIfStale: () => {} }, label: "~/repo" });
  const frame = async () => {
    for (let i = 0; i < 4; i++) { await Bun.sleep(40); await t.renderOnce(); }
    return t.captureCharFrame();
  };
  const shot = (name: string) => { if (process.env.SHOT) writeFileSync(`${process.env.SHOT}-${name}.json`, JSON.stringify(t.captureSpans())); };
  const press = async (...keys: string[]) => { for (const k of keys) { if (k === "enter") t.mockInput.pressEnter(); else if (k === "esc") t.mockInput.pressEscape(); else if (k === "down" || k === "up") t.mockInput.pressArrow(k); else t.mockInput.pressKey(k); await Bun.sleep(k === "esc" ? 120 : 15); await t.renderOnce(); } return frame(); };
  return { t, calls, press, frame, shot, keys: t.mockInput, change: () => { for (const l of listeners) l(); }, quits: () => quits };
}
const sent = (calls: unknown[][], name: string) => calls.filter((c) => c[0] === name);

describe("board", () => {
  it("draws the list of the default board over the full width, and opens a run's log with enter", async () => {
    const logs = { a: [entry("tool", "bash  npm test"), entry("text", "Looking at", 2)], b: [entry("text", "Other run")] };
    const b = await mount([run("a"), run("b", { status: "failed", error: "it broke" })], logs, 120);
    const first = await b.frame();
    expect(first).toMatch(/1 running · 0 waiting/);
    expect(first).toMatch(/START +NO +TICKET +STATUS +ELAPSED TOKENS RUN/);
    expect(first).toMatch(/▶.*Ticket a.*implement.*#a/);
    expect(first).not.toContain("npm test");
    expect(await b.press("enter")).toMatch(/Ticket a[\s\S]*▸ bash {2}npm test[\s\S]*Looking at/);
    logs.a[1]!.text = "Looking at the code";
    logs.a.push(entry("tool_end", "✓ 7 passed", 3));
    b.change();
    const grown = await b.frame();
    expect(grown).toContain("Looking at the code");
    expect(grown).toContain("✓ 7 passed");
    expect(grown).not.toContain("TICKET");
    expect(grown.match(/── implement ─/g)).toHaveLength(1);
    // q goes back first, and quits from the list only
    expect(await b.press("q")).toContain("TICKET");
    expect(b.quits()).toBe(0);
    const other = await b.press("down", "enter");
    expect(other).toMatch(/Other run[\s\S]*it broke/);
    expect(other).not.toContain("npm test");
    expect(b.calls).toEqual([["watch", "a"], ["unwatch", "a"], ["watch", "b"]]);
    await b.press("esc", "q");
    expect(b.quits()).toBe(1);
  });

  it("shows list and details side by side only after v, and on a wide terminal", async () => {
    const logs = { a: [entry("text", "First log")], b: [entry("text", "Second log")] };
    const b = await mount([run("a"), run("b")], logs, 140);
    expect(await b.press("v")).toMatch(/Ticket a[\s\S]*First log/);
    expect(await b.press("down")).toMatch(/Ticket b[\s\S]*Second log/);
    expect(await b.press("v")).not.toContain("Second log");
    const narrow = await mount([run("a")], logs, 70);
    expect(await narrow.press("v")).toContain("needs 110 columns");
    expect(await narrow.frame()).toMatch(/Ticket a.*implement/);
    expect(await narrow.press("enter")).toContain("First log");
  });

  it("selects with a click, opens with a second one, and searches", async () => {
    const b = await mount([run("a"), run("b")], { b: [entry("text", "Log of b")] }, 100);
    const y = (await b.frame()).split("\n").findIndex((l) => l.includes("Ticket b"));
    await b.t.mockMouse.click(20, y);
    expect(await b.frame()).toMatch(/▶.*Ticket b/);
    await b.t.mockMouse.click(20, y);
    expect(await b.frame()).toContain("Log of b");
    await b.press("esc", "/", "q");
    expect(await b.frame()).toContain("nothing matches");
    b.keys.pressBackspace();
    const found = await b.press("k", "e", "t", " ", "a", "enter");
    expect(found).toContain("Ticket a");
    expect(found).not.toContain("Ticket b");
    expect(await b.press("esc")).toContain("Ticket b");
    expect(b.quits()).toBe(0);
  });

  it("answers a gate: an option by its key, with a note, sent by enter only", async () => {
    const b = await mount([run("a", { status: "waiting", pending: gate })]);
    expect(await b.frame()).toMatch(/Accept plan\?.*#a/);
    expect(await b.press("a")).toMatch(/The plan[\s\S]*step one[\s\S]*Accept plan\?[\s\S]*▶ \[A\] Accept[\s\S]*\[R\] Revise/);
    await b.press("r");
    expect(sent(b.calls, "answer")).toEqual([]);
    b.keys.pressTab();
    await b.keys.typeText("q: smaller steps");
    expect(await b.frame()).toMatch(/▶ \[R\] Revise[\s\S]*note › q: smaller steps/);
    b.shot("answer");
    // the list is back afterwards
    expect(await b.press("enter")).toContain("TICKET");
    expect(sent(b.calls, "answer")).toEqual([["answer", "a", { value: "revise", text: "q: smaller steps" }]]);
    expect(b.quits()).toBe(0);
  });

  it("does not answer a newer question than the one on the screen", async () => {
    const state = run("a", { status: "waiting", pending: gate });
    const b = await mount([state]);
    await b.press("a");
    state.pending = { ...gate, id: "q2", title: "Merge it?" };
    b.keys.pressEnter();
    expect(await b.frame()).toContain("no longer open");
    expect(sent(b.calls, "answer")).toEqual([]);
  });

  it("steers a running agent, now or as a follow-up", async () => {
    const b = await mount([run("a")]);
    await b.press("s");
    await b.keys.typeText("use the cache");
    b.keys.pressTab();
    expect(await b.frame()).toContain("follow-up › use the cache");
    b.keys.pressEnter();
    expect(await b.frame()).toContain("Sent");
    expect(sent(b.calls, "steer")).toEqual([["steer", "a", "use the cache", "followUp"]]);
  });

  it("shows the diff of every file, side by side or unified", async () => {
    const b = await mount([run("a")], {}, 150);
    b.keys.pressKey("d", { shift: true });
    const split = await b.frame();
    expect(split).toMatch(/src\/a\.ts {2}\+1 −1/);
    expect(split).toMatch(/a - b;.*a \+ b;/);
    expect(split).toMatch(/b\.bin.*no lines to show/);
    expect(split).toContain("old.txt  +0 −2");
    await Bun.sleep(800);
    await b.frame();
    b.shot("diff");
    b.keys.pressKey("v");
    expect(await b.frame()).not.toMatch(/a - b;.*a \+ b;/);
    b.keys.pressKey("q");
    expect(await b.frame()).toContain("Ticket a");
    expect(b.quits()).toBe(0);
  });

  it("lets no escape sequence of a run reach the terminal", async () => {
    const esc = "\u001b";
    expect(clean(`a${esc}[31mred${esc}[0m${esc}]0;title\u0007b\r\u009b2J\tc`)).toBe("aredb2J  c");
    const b = await mount([run("a", { title: `x${esc}[2Jy` })], { a: [entry("command", `${esc}]52;c;aGk=\u0007done`)] });
    expect(await b.frame()).toContain("xy");
    const frame = await b.press("enter");
    expect(frame).toContain("xy");
    expect(frame).toContain("done");
    expect(frame).not.toContain("52;c");
  });
});

describe("tickets for the autopilot", () => {
  const tickets = [
    ticket("01", "Counter in Redis", { status: "resolved", state: "ready" }),
    ticket("02", "Rate limit middleware"),
    ticket("03", "Retry-After header", { state: "blocked", blockedBy: ["02"], openBlockers: ["02"] }),
    ticket("04", "Limits per API key"),
    ticket("05", "Admin page for limits", { status: "needs-triage", state: "waiting" }),
    ticket("06", "Document the limits", { state: "blocked", blockedBy: ["03"], openBlockers: ["03"] }),
    ticket("01", "Export as CSV", { feature: "export" }),
  ];
  const runs = () => [run("r4", { status: "waiting", title: "04: Limits per API key", inputs: { ticket: ".scratch/limits/issues/04.md" }, pending: gate })];

  it("lists what has to be done as the default board does", async () => {
    const b = await mount(runs(), {}, 130, tickets);
    const frame = await b.frame();
    expect(frame).toMatch(/limits +5 open · 1 done · 1 waiting/);
    expect(frame).toMatch(/○ +01 +Export as CSV +ready/);
    expect(frame).toMatch(/⊘ +03 +Retry-After header +waits for 02/);
    expect(frame).toMatch(/\? +\d\d:\d\d +04 +Limits per API key +\? Accept plan\?/);
    expect(frame).toMatch(/◌ +05 +Admin page for limits +needs-triage/);
    expect(frame).toMatch(/✓ +1 done +t show/);
    b.shot("list");
    expect(await b.press("down", "enter")).toContain("What Export as CSV means");
  });

  it("plans the checked tickets at once, and starts them only after y", async () => {
    const b = await mount(runs(), {}, 130, tickets);
    const order = (await b.frame()).split("\n");
    const at = (text: string) => order.findIndex((l) => l.includes(text));
    const select = async (text: string) => { await b.t.mockMouse.click(30, at(text)); return b.frame(); };
    await select("Retry-After");
    expect(await b.press(" ")).toContain("Ticket 03 waits for 02: check it too");
    expect(await b.press("down")).toMatch(/autopilot would run nothing to run +not 03 \(blocked by 02/);
    await select("Rate limit middleware");
    const planned = await b.press(" ");
    expect(planned).toContain("autopilot would run 02 → 03");
    expect(planned).toContain("s autopilot over 2 checked");
    b.shot("checked");
    expect(await b.press("s")).toMatch(/Start autopilot · limits[\s\S]*Start the autopilot\?/);
    expect(await b.press("n")).toContain("TICKET");
    expect(sent(b.calls, "start")).toEqual([]);
    expect(await b.press("s", "y")).toContain("Autopilot pass p1 started on auto/limits-x");
    expect(sent(b.calls, "start")).toEqual([["start", "limits", { tickets: ["limits/03", "limits/02"] }]]);
  });

  it("checks what a pass would run with *, and only tickets a pass can run, of one feature", async () => {
    const b = await mount(runs(), {}, 130, tickets);
    const order = (await b.frame()).split("\n");
    const select = async (text: string) => { await b.t.mockMouse.click(30, order.findIndex((l) => l.includes(text))); return b.frame(); };
    await select("Export as CSV");
    expect(await b.press("*")).toMatch(/☑ +01 +Export as CSV/);
    await select("Rate limit middleware");
    expect(await b.press(" ")).toContain("tickets of export are checked");
    const limits = await b.press("*");
    expect(limits).toMatch(/☑ +02[\s\S]*☑ +03[\s\S]*☑ +06/);
    expect(limits).not.toMatch(/☑ +01/);
    await select("Admin page");
    expect(await b.press(" ")).toContain("not ready-for-agent");
    expect(await b.press("esc")).not.toContain("☑");
  });

  it("shows a running pass on its feature, and what it takes next", async () => {
    const pass: AutoPass = { id: "p9", feature: "limits", branch: "auto/limits", from: "main", maxTickets: 5, deadline: Date.now() + 3_600_000, startedAt: 1, status: "running", tickets: [{ id: "limits/02", number: "02", title: "Rate limit middleware", path: ".scratch/limits/issues/02.md", result: "merged" }] };
    const b = await mount([], {}, 120, tickets, [pass]);
    const frame = await b.frame();
    expect(frame).toMatch(/limits +5 open.*⟳ autopilot p9 · 1 of 5 merged/);
    expect(frame).toMatch(/◆ +02 +Rate limit middleware +merged in pass p9/);
    expect(frame).toMatch(/› +03 +Retry-After header +next/);
    await b.t.mockMouse.click(10, frame.split("\n").findIndex((l) => l.includes("autopilot p9")));
    expect(await b.press("enter")).toContain("pass p9 limits: running");
  });
});

describe("splitDiff", () => {
  it("names the files and counts their lines", () => {
    const { head, files } = splitDiff(DIFF);
    expect(head).toContain("2 files changed");
    expect(files.map((f) => [f.path, f.added, f.removed, f.hunks])).toEqual([["src/a.ts", 1, 1, true], ["b.bin", 0, 0, false], ["old.txt", 0, 2, true]]);
    expect(splitDiff("(demo: no git)")).toEqual({ head: "(demo: no git)", files: [] });
  });
});
