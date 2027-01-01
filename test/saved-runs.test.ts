// Runs that left the board: found again by the ticket they did, and opened from the list with their
// path, their ticket (i) and what they changed (D, from the merge commit).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { AutoPass } from "../src/board/auto.ts";
import { Backlog } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import { SavedRuns } from "../src/board/saved-runs.ts";
import type { LogEntry, RunState } from "../src/engine/types.ts";
import { mergedRunDiff } from "../src/exec/git.ts";
import { BoardApp, type Pane } from "../src/tui/app.ts";
import { git, makeRepo, strip, waitFor } from "./helpers.ts";

const path = (number: string) => `.scratch/aoc/issues/${number}-x.md`;

/** A repo with a ticket file per entry (number → status) */
function makeSavedRepo(tickets: Record<string, string>): string {
  const files: Record<string, string> = {};
  for (const [number, status] of Object.entries(tickets)) files[path(number)] = `# ${number}: Day ${number}\n\n**Status:** ${status}\n\nWhat to build on day ${number}\n`;
  const dir = makeRepo(files);
  mkdirSync(join(dir, ".board/runs"), { recursive: true });
  writeFileSync(join(dir, ".git/info/exclude"), ".board/\n");
  return dir;
}

function save(repo: string, id: string, number: string, over: Partial<RunState> = {}): void {
  const stage = (nodeId: string, type: string) => ({ nodeId, type, label: nodeId, visit: 1, status: "succeeded", startedAt: 0, endedAt: 60_000 });
  const run = {
    id,
    title: `${number}: Day ${number}`,
    status: "succeeded",
    repo,
    repoName: "r",
    workflowName: "ImplementTicket",
    workflowPath: join(repo, "gone.dot"),
    worktree: `${repo}-run-${id}`,
    branch: `run/${id}`,
    baseBranch: "auto/aoc",
    inputs: { ticket: path(number) },
    goal: "g",
    history: [stage("start", "start"), stage("implement", "agent"), stage("exit", "exit")],
    visits: {},
    context: { "response.implement": `What ${id} answered` },
    stats: { tokens: 0, cost: 0 },
    createdAt: 0,
    updatedAt: 0,
    finishedAt: 60_000,
    merged: true,
    closed: "merged",
    ...over,
  };
  writeFileSync(join(repo, ".board/runs", `${id}.json`), JSON.stringify(run));
}

/** A branch run/<id> that adds a file, merged like RunManager.merge does and deleted */
function merge(repo: string, id: string, file: string): void {
  git(repo, "checkout", "-q", "-b", `run/${id}`);
  writeFileSync(join(repo, file), `by ${id}\n`);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", `agent-fab(${id}): implement #1`);
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", `agent-fab: Day (ImplementTicket, run ${id})`, `run/${id}`);
  git(repo, "branch", "-q", "-D", `run/${id}`);
}

describe("SavedRuns", () => {
  it("finds the last merged or delivered run of a ticket, or the one a pass merged", () => {
    const repo = makeSavedRepo({});
    let now = 0;
    const saved = new SavedRuns(repo, () => now);
    assert.equal(saved.forTicket(path("01")), undefined);
    save(repo, "aaa", "01", { finishedAt: 1 });
    save(repo, "bbb", "01", { finishedAt: 3, closed: "delivered" });
    save(repo, "ccc", "01", { finishedAt: 5, closed: "discarded" });
    save(repo, "ddd", "01", { finishedAt: 7, merged: undefined, closed: undefined });
    save(repo, "eee", "02", { closed: undefined });
    writeFileSync(join(repo, ".board/runs/broken.json"), "{");
    assert.equal(saved.forTicket(path("01")), undefined, "not read again on every frame");
    now = 2000;
    assert.equal(saved.forTicket(path("01")), "bbb", "neither the discarded one nor the one on the board");
    assert.equal(saved.forTicket(path("01"), "aaa"), "aaa", "the pass knows which one it merged");
    assert.equal(saved.forTicket(path("01"), "zzz"), undefined, "that one is gone: not another one instead");
    assert.equal(saved.forTicket(path("02")), "eee", "older runs have only merged");
    assert.equal(saved.read("bbb")?.closed, "delivered");
    rmSync(join(repo, ".board/runs/bbb.json"));
    now = 4000;
    assert.equal(saved.forTicket(path("01")), "aaa");

    // a pass merged fff into its branch and was discarded: aaa did the ticket after all
    save(repo, "fff", "01", { finishedAt: 9 });
    const pass = { id: "p1", tickets: [{ id: "aoc/01", result: "merged", run: "fff" }] };
    const savePass = (over: object) => writeFileSync(join(repo, ".board/auto/p1.json"), JSON.stringify({ ...pass, ...over }));
    mkdirSync(join(repo, ".board/auto"));
    savePass({});
    now = 6000;
    assert.equal(saved.forTicket(path("01")), "fff", "while the pass is open");
    savePass({ closed: "discarded" });
    now = 8000;
    assert.equal(saved.forTicket(path("01")), "aaa");
  });
});

describe("what the list shows of a closed run", () => {
  it("is when it started, how long it worked without interruptions, and what it used", () => {
    const repo = makeSavedRepo({ "01": "resolved", "02": "resolved" });
    const stats = { tokens: 1200, cost: 0.5 };
    save(repo, "aaa", "01", { createdAt: 1000, finishedAt: 25_000_000, activeMs: 286_000, stats });
    save(repo, "bbb", "02", { createdAt: 1000, finishedAt: 61_000 });
    const saved = new SavedRuns(repo);
    assert.deepEqual(saved.past(path("01")), { id: "aaa", startedAt: 1000, workedMs: 286_000, stats });
    assert.equal(saved.past(path("02"))?.workedMs, 60_000, "an older run did not count it: from start to end");
    assert.equal(saved.past(path("03")), undefined);
  });
});

describe("mergedRunDiff", () => {
  it("is what the run's merge commit brought in, also once another branch has it", async () => {
    const repo = makeSavedRepo({});
    merge(repo, "abc123", "one.txt");
    merge(repo, "def456", "two.txt");
    git(repo, "checkout", "-q", "--orphan", "other");
    const diff = (await mergedRunDiff(repo, "abc123"))!;
    assert.match(diff, /\+by abc123/);
    assert.doesNotMatch(diff, /two\.txt/);
    assert.equal(await mergedRunDiff(repo, "nope"), undefined);
  });

  it("does not run external diff or textconv programs for a run saved from a sandbox", async () => {
    const repo = makeSavedRepo({});
    writeFileSync(join(repo, ".gitattributes"), "*.txt diff=evil\n");
    writeFileSync(join(repo, "data.txt"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    git(repo, "checkout", "-q", "-b", "run/abc");
    writeFileSync(join(repo, "data.txt"), "changed\n");
    git(repo, "commit", "-qam", "run change");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", "-m", "agent-fab: T (Mini, run abc)", "run/abc");
    save(repo, "abc", "01", { sandbox: "box" });
    const marker = join(dirname(repo), "diff-program-ran");
    const script = join(dirname(repo), "textconv.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat "$1"\n`, { mode: 0o755 });
    git(repo, "config", "diff.evil.textconv", script);
    const withTextconv = await mergedRunDiff(repo, "abc");
    assert.match(withTextconv ?? "", /\+changed/);
    assert.equal(existsSync(marker), false, "textconv program did not run for a sandboxed run");

    git(repo, "config", "--unset", "diff.evil.textconv");
    const external = join(dirname(repo), "external.sh");
    writeFileSync(external, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ngit diff --no-index -- "$2" "$5" || true\n`, { mode: 0o755 });
    git(repo, "config", "diff.external", external);
    const withExternal = await mergedRunDiff(repo, "abc");
    assert.match(withExternal ?? "", /\+changed/);
    assert.equal(existsSync(marker), false, "external diff program did not run for a sandboxed run");
  });
});

describe("a merged or done ticket in the list", () => {
  async function setup(pane?: Pane) {
    const repo = makeSavedRepo({ "01": "ready-for-agent", "02": "resolved", "03": "resolved" });
    save(repo, "abc123", "01");
    save(repo, "def456", "02", { closed: "delivered", baseBranch: "main", context: { pr_url: "https://example.test/pr/7" } });
    merge(repo, "abc123", "one.txt");
    const pass = { id: "p1", feature: "aoc", branch: "auto/aoc", from: "main", workflowPath: "", maxTickets: 1, deadline: 0, startedAt: 0, status: "finished", tickets: [{ id: "aoc/01", number: "01", title: "", path: path("01"), result: "merged", run: "abc123" }] } as AutoPass;
    const manager = { repo, list: () => [], get: () => undefined, autopilot: { passes: () => [pass] }, diff: () => assert.fail("not on the board"), discard: () => assert.fail("only looked at") } as unknown as Board;
    const backlog = new Backlog(repo);
    await backlog.refresh();
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} }, terminal: { rows: 30, columns: 140 }, demo: false, onQuit: () => {}, ...(pane ? { pane } : {}) });
    const screen = () => strip(app.render(140));
    const until = async (what: RegExp) => {
      await waitFor(() => what.test(screen()), String(what), 2_000);
      assert.match(screen(), what);
    };
    return { app, screen, until, repo };
  }

  it("opens the path of its run with ⏎, from there the ticket with i and the changes with D; esc goes back step by step", async () => {
    const { app, screen, until } = await setup();
    app.handleInput("j");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/);
    assert.match(screen(), /⏎ run {2}i ticket/);
    app.handleInput("\r");
    assert.match(screen(), /✓ merged into auto\/aoc/);
    assert.match(screen(), /✓ implement +agent +1m 00s/);
    assert.doesNotMatch(screen(), /Worktree|steer|m merge|x abort|ready to merge/, "its worktree is gone and nothing acts on it");
    app.handleInput("k");
    assert.match(screen(), /What abc123 answered/);
    for (const key of ["d", "m", "x", "s", "w"]) app.handleInput(key);
    assert.match(screen(), /What abc123 answered/, "other keys do nothing");

    app.handleInput("i");
    assert.match(screen(), /What to build on day 01/);
    app.handleInput("\x1b");
    assert.match(screen(), /What abc123 answered/, "back at the same stage");
    app.handleInput("D");
    await until(/Diff run\/abc123 against auto\/aoc/);
    const content = app.screen(140).body?.content;
    assert.match(content?.kind === "diff" ? content.text : "", /\+by abc123/, "the screen draws the diff itself");
    app.handleInput("\x1b");
    assert.match(screen(), /What abc123 answered/);
    app.handleInput("\x1b");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/, "and on its line again");
    app.handleInput("i");
    assert.match(screen(), /What to build on day 01/, "i shows the ticket from the list, too");
    app.handleInput("\x1b");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/);
  });

  it("shows the path its run took beside the list with v, the ticket with i", async () => {
    const { app, screen } = await setup();
    app.handleInput("j");
    app.handleInput("v");
    assert.match(screen(), /│ +✓ merged into auto\/aoc[\s\S]*│ +─ Path · \d+ stages ─[\s\S]*✓ implement +agent +1m 00s[\s\S]*─ Last response · implement ─[\s\S]*What abc123 answered/);
    assert.equal(app.screen(140).body, undefined, "there is no live log any more");
    app.handleInput("i");
    assert.match(screen(), /What to build on day 01/);
    app.handleInput("\x1b");
    app.handleInput("t");
    for (let i = 0; i < 4; i++) app.handleInput("j");
    assert.match(screen(), /▶ ✓ .*03 {2}Day 03[\s\S]*/);
    assert.match(screen(), /│ .*What to build on day 03/, "without a saved run: the ticket");
  });

  it("does so for done tickets; one without a saved run shows the ticket", async () => {
    const { app, screen, until } = await setup();
    app.handleInput("t");
    for (let i = 0; i < 3; i++) app.handleInput("j");
    assert.match(screen(), /▶ ✓ .*02 {2}Day 02/);
    app.handleInput("\r");
    assert.match(screen(), /✓ delivered as https:\/\/example\.test\/pr\/7/);
    app.handleInput("D");
    await until(/The merge commit of run def456 is not in this repo: it was delivered as/);
    app.handleInput("\x1b");
    app.handleInput("j");
    assert.match(screen(), /▶ ✓ .*03 {2}Day 03/);
    assert.match(screen(), /⏎ ticket/);
    app.handleInput("w");
    assert.match(screen(), /Ticket 03 has no saved log/);
    app.handleInput("\r");
    assert.match(screen(), /What to build on day 03/);
  });

  it("joins append entries of a saved log before limiting, so the first stage stays with more than 3000 fragments", async () => {
    const { app, repo } = await setup();
    const entries: LogEntry[] = [{ t: 1, nodeId: "implement", kind: "text", text: "first stage sentence: " }];
    let t = 2;
    for (let i = 0; i < 3500; i++) entries.push({ t: t++, nodeId: "implement", kind: "text", text: `word${i} `, append: true });
    entries.push({ t: t++, nodeId: "checks", kind: "command", text: "$ npm test\n" });
    entries.push({ t: t++, nodeId: "checks", kind: "command", text: "ok 1", append: true });
    writeFileSync(join(repo, ".board/runs/abc123.log.jsonl"), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);

    const saved = new SavedRuns(repo);
    const log = saved.log("abc123");
    assert.equal(log.length, 2, "all fragments joined before the limit");
    assert.equal(log[0]!.nodeId, "implement");
    assert.ok(log[0]!.text.startsWith("first stage sentence: word0 word1 "), "the beginning of the stage survived");
    assert.ok(log[0]!.text.endsWith("word3499 "));
    assert.equal(log[1]!.nodeId, "checks");
    assert.equal(log[1]!.text, "$ npm test\nok 1");

    app.handleInput("j");
    app.handleInput("w");
    const content = app.screen(140).body?.content;
    assert.equal(content?.kind, "log");
    if (content?.kind === "log") {
      assert.deepEqual(content.log, log);
      assert.equal(content.log[0]!.nodeId, "implement", "the first stage is still in the log shown");
    }
  });

  it("shows the saved log of a merged ticket with w, read-only and with the scroll keys, and goes back", async () => {
    const calls: string[] = [];
    let scrolledTo: string | undefined;
    const pane: Pane = {
      scrollBy: (lines) => calls.push(`by ${lines}`),
      scrollTo: (edge) => {
        scrolledTo = edge;
      },
      page: 10,
      below: 0,
      toFile() {},
      toggleSplit() {},
    };
    const { app, screen, repo, until } = await setup(pane);
    const entries = [
      { t: 1, nodeId: "implement", kind: "text" as const, text: "What **abc123** said", append: false },
      { t: 2, nodeId: "checks", kind: "command" as const, text: "$ npm test\nok", append: false },
    ];
    writeFileSync(join(repo, ".board/runs/abc123.log.jsonl"), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    app.handleInput("j");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/);
    assert.match(screen(), /w log/);
    app.handleInput("w");
    const shown = screen();
    assert.match(shown, /✓ merged into auto\/aoc/);
    assert.match(shown, /↑↓ ⇧↑↓ PgUp\/PgDn scroll  esc back/);
    assert.doesNotMatch(shown, /steer|follow-up|⏎ send/, "no field for messages");
    const content = app.screen(140).body?.content;
    assert.equal(content?.kind, "log");
    if (content?.kind === "log") {
      assert.equal(content.run.id, "abc123");
      assert.deepEqual(content.log, entries);
    }

    app.handleInput("\x1b[B");
    app.handleInput("\x1b[6~");
    app.handleInput("\x15");
    assert.deepEqual(calls, ["by 1", "by 10", "by -5"]);
    app.handleInput("\x1b[H");
    assert.equal(scrolledTo, "start");
    app.handleInput("\x1b[F");
    assert.equal(scrolledTo, "end");
    app.handleInput("\x1b");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/, "esc goes back to the ticket's line");

    // also in the view of its run: w shows the same saved log, esc returns to that view
    app.handleInput("\r");
    await until(/w log {2}D diff/);
    app.handleInput("w");
    assert.match(screen(), /✓ merged into auto\/aoc/);
    assert.doesNotMatch(screen(), /steer|follow-up|⏎ send/);
    app.handleInput("\x1b");
    assert.match(screen(), /w log {2}D diff/);
  });

  it("shows the saved log of a done ticket with w", async () => {
    const { app, screen, repo } = await setup();
    const entries = [{ t: 1, nodeId: "implement", kind: "text" as const, text: "Done ticket log", append: false }];
    writeFileSync(join(repo, ".board/runs/def456.log.jsonl"), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    app.handleInput("t");
    for (let i = 0; i < 3; i++) app.handleInput("j");
    assert.match(screen(), /▶ ✓ .*02 {2}Day 02/);
    assert.match(screen(), /w log/);
    app.handleInput("w");
    assert.match(screen(), /✓ delivered as https:\/\/example\.test\/pr\/7/);
    assert.match(screen(), /esc back/);
    const content = app.screen(140).body?.content;
    assert.equal(content?.kind, "log");
    if (content?.kind === "log") assert.deepEqual(content.log, entries);
  });

  it("says so instead of showing an empty view when a ticket has no saved log", async () => {
    const { app, screen } = await setup();
    app.handleInput("j");
    assert.match(screen(), /▶ ◆ .*01 {2}Day 01/);
    app.handleInput("w");
    assert.match(screen(), /Run abc123 has no saved log/);
    assert.equal(app.screen(140).body, undefined, "no empty log view");
    assert.equal((app as unknown as { view: { kind: string } }).view.kind, "board");
  });
});
