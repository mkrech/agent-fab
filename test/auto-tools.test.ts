// The autopilot from pi and opencode (board_auto_*, board_status) and from the board (A) through a
// real daemon, and the daemon keeping the Mac awake while a pass runs. Real git, a fake agent that implements a ticket
// and resolves it as implement-ticket does.

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/agent-fab.ts";
import type { AutoPass } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { Backlog, type Ticket } from "../src/board/backlog.ts";
import { heldByPass, orderBacklog } from "../src/tui/autopilot-view.ts";
import { renderBoard } from "../src/tui/board-view.ts";
import { BoardApp } from "../src/tui/app.ts";
import { stripTerminalSequences, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { socketPath } from "../src/control/protocol.ts";
import { type Daemon, keepAwake, startDaemon } from "../src/daemon.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

interface Ctx {
  hasUI: boolean;
  cwd?: string;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}
interface Tool {
  execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: Ctx): Promise<{ content: { type: string; text: string }[] }>;
}

const WORKFLOW = `digraph ImplementTicket {
  graph [goal="Implement the ticket {{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  start -> implement -> exit
}`;
const ticket = (number: string, title: string, status = "ready-for-agent", blockedBy = "None") =>
  `# ${number}: ${title}\n\n**Blocked by:** ${blockedBy}\n**Status:** ${status}\n`;

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-auto-tools-")));
const sockets = join(root, "sockets");
const repo = join(root, "app");
const tools: Record<string, Tool> = {};
const saved = { socketDir: process.env.AGENT_FAB_SOCKET_DIR, autostart: process.env.AGENT_FAB_AUTOSTART };
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
let daemon: Daemon;

/** Fake agent: writes done-<NN>.txt and resolves the ticket in the run's worktree */
const executors = (_run: RunState): Executors => ({
  async openSession(options) {
    return {
      async prompt(text: string) {
        const path = /(\.scratch\/\S+\.md)/.exec(text)?.[1];
        if (path) {
          writeFileSync(join(options.cwd, `done-${/\/(\d+)-[^/]*$/.exec(path)![1]}.txt`), "done\n");
          const file = join(options.cwd, path);
          writeFileSync(file, readFileSync(file, "utf8").replace(/\*\*Status:\*\* .*/, "**Status:** resolved"));
        }
        return { text: "done", aborted: false };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async close() {},
    };
  },
  runCommand: runShell,
  checkpoint: commitAll,
});

const confirming = (answer: boolean, asked: string[] = []): Ctx => ({
  hasUI: true,
  cwd: repo,
  ui: {
    async confirm(title, message) {
      asked.push(`${title}\n${message}`);
      return answer;
    },
  },
});
const call = async (tool: string, params: Record<string, unknown>, ctx: Ctx = confirming(true)) =>
  (await tools[tool]!.execute("t", params, undefined, undefined, ctx)).content[0]!.text;

async function settled(id: string): Promise<AutoPass> {
  const start = Date.now();
  while (daemon.auto.get(id)!.status === "running") {
    if (Date.now() - start > 20_000) throw new Error("pass still running");
    await new Promise((r) => setTimeout(r, 25));
  }
  return daemon.auto.get(id)!;
}

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  process.env.AGENT_FAB_AUTOSTART = "0";
  extension({ on() {}, registerCommand() {}, registerTool: (t: Tool & { name: string }) => (tools[t.name] = t) } as never);
  const files: Record<string, string> = {
    "README.md": "# app\n",
    ".board/workflows/implement-ticket.dot": WORKFLOW,
    ".scratch/calc/issues/01-add.md": ticket("01", "Add"),
    ".scratch/calc/issues/02-sub.md": ticket("02", "Sub", "ready-for-agent", "01"),
    ".scratch/calc/issues/03-docs.md": ticket("03", "Docs", "ready-for-human"),
    ".scratch/misc/issues/01-misc.md": ticket("01", "Misc"),
    ".scratch/ui/issues/01-dark.md": ticket("01", "Dark"),
    ".scratch/api/issues/01-get.md": ticket("01", "Get"),
  };
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const manager = new RunManager({ repo, executors });
  daemon = await startDaemon({ repo, manager, socket: socketPath(repo, sockets), idleMs: 0, log: () => {} });
});

after(async () => {
  await daemon?.stop("test");
  for (const [key, value] of [["AGENT_FAB_SOCKET_DIR", saved.socketDir], ["AGENT_FAB_AUTOSTART", saved.autostart]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("autopilot tools", () => {
  it("board_auto_start shows the plan and asks; board_status shows the pass; board_auto_merge takes it over", async () => {
    const asked: string[] = [];
    assert.equal(await call("board_auto_start", { feature: "calc" }, confirming(false, asked)), "The user declined to start the autopilot over calc.");
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /^Start autopilot\?\napp: autopilot over calc, one ticket after another \(if each succeeds\):\n {2}01 Add\n {2}02 Sub\nNot run:\n {2}03 Docs: Status ready-for-human, not ready-for-agent\n/);
    assert.match(asked[0]!, /new branch auto\/calc-<date> made from main; main and the checkout stay as they are\./);
    assert.match(asked[0]!, /ends after 10 ticket\(s\) or 8 h/);
    assert.equal(daemon.auto.list().length, 0, "nothing started");
    await assert.rejects(call("board_auto_start", { feature: "calc" }, { hasUI: false, cwd: repo, ui: { confirm: async () => true } }), /needs the user's confirmation/);

    const started = await call("board_auto_start", { feature: "calc", maxTickets: 5 });
    assert.match(started, /^Started autopilot pass (\w+) over calc on app: branch auto\/calc-\d{4}-\d\d-\d\d; ticket 01 runs as #\w+\.$/);
    const pass = await settled(daemon.auto.list()[0]!.id);
    assert.equal(pass.status, "finished");

    const status = await call("board_status", {});
    assert.match(status, new RegExp(`  Autopilot\\n  pass ${pass.id} calc: finished, 2 merged on ${pass.branch}, 1 skipped\\n    no ready ticket left\\n    01 Add: merged in \\d+s\\n    02 Sub: merged in \\d+s\\n    03 Docs: skipped: Status ready-for-human, not ready-for-agent`));
    await assert.rejects(call("board_auto_stop", {}), /No running autopilot pass on the running boards/);
    await assert.rejects(call("board_auto_resume", { pass: pass.id }), /is finished: start a new one/);

    // not taken over yet: main still has 01 and 02 open, but nothing may build them again
    const held = `merged in autopilot pass ${pass.id} on ${pass.branch}, not taken over yet`;
    assert.match(readFileSync(join(repo, ".scratch/calc/issues/01-add.md"), "utf8"), /Status:\*\* ready-for-agent/);
    await assert.rejects(call("board_start_ticket", { ticket: "calc/01" }), new RegExp(`Ticket 01 is ${held.replace(/[()/]/g, "\\$&")}`));
    assert.match(await call("board_status", {}), new RegExp(`ticket calc/01 Add \\(ready-for-agent\\) — ${held.replace(/[()/.]/g, "\\$&")}\\n`), "board_status says why");
    // and no second pass starts until this one is taken over, over any feature
    await assert.rejects(
      call("board_auto_start", { feature: "misc" }),
      new RegExp(`Pass ${pass.id} \\(calc\\) is finished, not taken over yet: take it over \\(m or p in the autopilot overview, board_auto_merge or board_auto_deliver\\) or discard it`),
    );

    const mergeAsked: string[] = [];
    assert.match(await call("board_auto_merge", {}, confirming(false, mergeAsked)), /^The user declined: pass \w+ is unchanged\.$/);
    assert.equal(mergeAsked[0], `Merge autopilot branch?\napp: Merge ${pass.branch} into main with --no-ff, then delete ${pass.branch}. Its tickets:\n  01 Add\n  02 Sub`);
    assert.equal(await call("board_auto_merge", {}), `Merged ${pass.branch} (2 ticket(s)) into main on app and deleted the branch.`);
    assert.equal(readFileSync(join(repo, "done-02.txt"), "utf8"), "done\n", "main is checked out: the checkout has the work");
    assert.match(readFileSync(join(repo, ".scratch/calc/issues/01-add.md"), "utf8"), /Status:\*\* resolved/);
    assert.equal(git("branch", "--list", pass.branch), "");
    assert.match(git("log", "-1", "--format=%s"), new RegExp(`^agent-fab: autopilot calc \\(2 ticket\\(s\\), pass ${pass.id}\\)$`));
    assert.equal(git("status", "--porcelain"), "");
    await assert.rejects(call("board_auto_merge", { pass: pass.id }), /was merged already/);
    assert.match(await call("board_status", {}), new RegExp(`pass ${pass.id} calc: merged into main, 2 merged`));

    // nothing left in calc now that main has it
    assert.match(await call("board_auto_start", { feature: "calc" }), /^Nothing for the autopilot in calc on app: no ready ticket\.\n {2}03 Docs: Status ready-for-human/);
  });

  it("board_auto_discard drops a pass's branch; merge refuses a pass that merged nothing", async () => {
    await call("board_auto_start", { feature: "misc" });
    const pass = await settled(daemon.auto.list()[0]!.id);
    assert.equal(pass.feature, "misc");
    const main = git("rev-parse", "main");
    const asked: string[] = [];
    assert.equal(await call("board_auto_discard", { pass: pass.id }, confirming(true, asked)), `Deleted ${pass.branch} on app; nothing was merged.`);
    assert.match(asked[0]!, /^Discard autopilot branch\?\napp: Delete auto\/misc-[\d-]+; nothing is merged, and these tickets stay open:\n {2}01 Misc$/);
    assert.equal(git("rev-parse", "main"), main);
    assert.equal(git("branch", "--list", pass.branch), "");
    await assert.rejects(daemon.auto.merge(pass.id), /was discarded already/);
  });
});

describe("the autopilot on the board", () => {
  const screen = (app: BoardApp) => app.render(160).map((l) => stripTerminalSequences(l).trimEnd()).join("\n");
  /** The text of the open dialog, its wrapped lines joined */
  const dialog = (app: BoardApp) =>
    screen(app)
      .split("\n")
      .filter((l) => /│.*│/.test(l))
      .map((l) => l.slice(l.indexOf("│") + 1, l.lastIndexOf("│")).trim())
      .join(" ")
      .replace(/\s+/g, " ");
  async function until(check: () => boolean, what: string): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 20_000) throw new Error(`timed out: ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("A asks which feature, shows the plan, starts the pass, and m takes it over", async () => {
    const board = await RemoteBoard.connect(socketPath(repo, sockets));
    const backlog = new Backlog(repo);
    await backlog.refresh();
    const app = new BoardApp({ manager: board, backlog, tui: { requestRender() {} } as unknown as TUI, terminal: { rows: 40, columns: 160 } as unknown as Terminal, demo: false, layout: "board", onQuit: () => {}, onStop: () => {} });
    try {
      assert.match(screen(app), /A autopilot {2}v list {2}q detach/);
      assert.doesNotMatch(screen(app).split("\n")[1]!, /autopilot/, "no open pass: nothing in the header");

      // api 01, misc 01 (discarded before) and ui 01 are ready; without a selected ticket A does not guess
      (app as unknown as { selectedId?: string }).selectedId = undefined;
      (app as unknown as { selectedColumn: number }).selectedColumn = 1;
      app.handleInput("A");
      assert.match(screen(app), /Ready tickets in api, misc, ui: select a ticket of the feature in the backlog, then A/);

      (app as unknown as { selectedColumn: number }).selectedColumn = 0;
      for (let i = 0; i < 10 && (app as unknown as { selectedId?: string }).selectedId !== "ui/01"; i++) {
        app.handleInput("\x1b[B");
        app.render(160);
      }
      app.handleInput("A");
      await until(() => /Start autopilot/.test(screen(app)), "the plan");
      assert.match(dialog(app), /Autopilot over ui, one ticket after another \(if each succeeds\):[\s\S]*01 Dark[\s\S]*made from main/);
      app.handleInput("n");
      assert.equal(daemon.auto.list().filter((p) => p.feature === "ui").length, 0, "n starts nothing");

      app.handleInput("A");
      await until(() => /Start autopilot/.test(screen(app)), "the plan again");
      app.handleInput("y");
      await until(() => daemon.auto.list().some((p) => p.feature === "ui"), "the pass");
      const passesBefore = daemon.auto.list().length - 1;
      const pass = await settled(daemon.auto.list().find((p) => p.feature === "ui")!.id);
      await until(() => /finished, 1 merged/.test(screen(app)), "the overview");
      assert.match(screen(app), new RegExp(`✓ Autopilot pass ${pass.id} over ui started on ${pass.branch}`), "in the bottom line for a while");
      (app as unknown as { message?: unknown }).message = undefined;
      const overview = screen(app);
      assert.match(overview, new RegExp(`Autopilot\\n─+\\n {3}pass ${pass.id} ui: finished, 1 merged on ${pass.branch}`));
      assert.match(overview, /01 Dark: merged/);
      assert.match(overview, new RegExp(`to look first: git log main\\.\\.${pass.branch}`));
      assert.match(overview, /m merge {2}p PR {2}d discard {2}esc back/, "no new pass until this one is taken over");
      assert.doesNotMatch(overview, /x stop|r resume/);
      app.handleInput("s");
      await until(() => screen(app).includes(`Pass ${pass.id} (ui) is finished, not taken over yet`), "s says why no new pass starts");
      assert.equal(daemon.auto.list().length, passesBefore + 1, "and starts none");
      (app as unknown as { message?: unknown }).message = undefined;

      app.handleInput("\x1b");
      assert.match(screen(app).split("\n")[1]!, /✓ autopilot ui · 1 merged · take it over {2}A$/, "the header names the open pass");
      assert.match(
        screen(app),
        new RegExp(`● Backlog 3 ◆1 ✓2 [^\\n]*\\n┌─+┐ [^\\n]*\\n│◆ autopilot ui · ${pass.id} +│[^\\n]*\\n│✓ finished · 1 merged +│[^\\n]*\\n│no ready ticket left +│[^\\n]*\\n│ +\\[A\\] take over│[^\\n]*\\n└─+┘[^\\n]*\\n┌▶?─+┐`),
        "the open pass on top of the backlog, above the open tickets",
      );
      // ui 01 is still ready-for-agent in main, but done on the collection branch: not started again
      await backlog.refresh();
      assert.equal(backlog.get("ui/01")!.state, "ready");
      const column = screen(app);
      assert.match(column, /● Backlog 3 ◆1 ✓2 /, "open, merged in the pass, done: counted apart");
      assert.match(
        column,
        new RegExp(`│calc · 03 +│[\\s\\S]*── autopilot ${pass.id} ─+\\n┌▶─+┐\\n│ui · 01 +◆ merged│\\n│Dark +│\\n└─+┘\\n── done ─+\\n`),
        "below the open tickets, under a line of its pass, flat, without [s]tart; then the done ones",
      );
      (app as unknown as { selectedColumn: number }).selectedColumn = 0;
      (app as unknown as { selectedId?: string }).selectedId = "ui/01";
      app.handleInput("s");
      assert.match(screen(app), new RegExp(`✗ Ticket 01 is merged in autopilot pass ${pass.id} on ${pass.branch}, not taken over yet`));
      (app as unknown as { message?: unknown }).message = undefined;
      app.handleInput("A");
      app.handleInput("m");
      assert.match(dialog(app), new RegExp(`Merge ${pass.branch} \\(1 ticket\\(s\\)\\) into main \\(--no-ff\\) and delete it\\?`));
      app.handleInput("y");
      await until(() => daemon.auto.get(pass.id)!.closed === "merged", "the merge");
      await until(() => /merged into main/.test(screen(app)), "the overview after the merge");
      await until(() => screen(app).includes(`✓ Pass ${pass.id} merged into main`), "the message");
      assert.equal(backlog.get("ui/01")?.status, "resolved", "read again before the message, not up to 2 s later");
      assert.equal(readFileSync(join(repo, "done-01.txt"), "utf8"), "done\n");
      assert.doesNotMatch(screen(app), /m merge/, "taken over: nothing left to do with it");
    } finally {
      board.close();
    }
  });

  it("orders the backlog: open tickets, each open pass's merged ones, then the done ones", () => {
    const t = (id: string, status = "ready-for-agent") => ({ id, status }) as Ticket;
    const tickets = [t("a/03"), t("a/01"), t("b/01"), t("a/02"), t("a/09", "resolved")];
    const pass = (id: string, merged: string[], closed?: AutoPass["closed"]) =>
      ({ id, closed, tickets: merged.map((m) => ({ id: m, result: "merged" })) }) as unknown as AutoPass;
    const held = heldByPass([pass("p2", ["a/02", "a/01"]), pass("p1", ["b/01"]), pass("p0", ["a/03"], "merged")]);
    assert.deepEqual([...held], [["a/02", "p2"], ["a/01", "p2"], ["b/01", "p1"]], "taken over: not held");
    assert.deepEqual(orderBacklog(tickets, held).map((x) => x.id), ["a/03", "a/02", "a/01", "b/01", "a/09"]);
    assert.deepEqual(orderBacklog(tickets, new Map()).map((x) => x.id), tickets.map((x) => x.id), "no pass: as it was");
  });

  it("leaves the pass card out of a board too short for it and a ticket card", () => {
    const pass = { id: "p1", feature: "calc", status: "finished", reason: "no ready ticket left", tickets: [] } as unknown as AutoPass;
    const ticket = { id: "calc/01", feature: "calc", number: "01", title: "Add", status: "ready-for-agent", state: "ready", criteria: { total: 0, done: 0 }, warnings: [] } as unknown as Ticket;
    const model = { runs: [], tickets: [ticket], selectedColumn: 0, filter: "", filterActive: false, repoLabel: "r", now: 0, demo: false, pass };
    const plain = (height: number) => renderBoard(model, 120, height).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(plain(19), /│◆ autopilot calc · p1 +│[\s\S]*│calc · 01 /, "card, then the ticket");
    assert.doesNotMatch(plain(18), /◆ autopilot/);
    assert.match(plain(18), /│calc · 01 /);
  });

  it("x stops a running pass, r resumes it; a board without a daemon has no autopilot", async () => {
    const running = { id: "p1", feature: "calc", branch: "auto/calc-x", from: "main", workflowPath: "", maxTickets: 10, deadline: Date.now() + 3600_000, startedAt: 0, status: "running", current: "abc", tickets: [{ id: "calc/01", number: "01", title: "Add", path: "", result: "running", run: "abc" }] } as AutoPass;
    let passes: AutoPass[] = [running];
    const acted: string[] = [];
    const manager = new RunManager({ repo: join(root, "none"), executors });
    let runOnBoard: RunState["status"] | undefined = "running";
    Object.defineProperty(manager, "get", { value: (id: string) => (id === "abc" && runOnBoard ? { state: { id, status: runOnBoard }, log: [] } : undefined) });
    const make = (autopilot: unknown) => {
      if (autopilot) Object.defineProperty(manager, "autopilot", { value: autopilot, configurable: true });
      return new BoardApp({ manager, backlog: new Backlog("/nonexistent", { noGit: true }), tui: { requestRender() {} } as unknown as TUI, terminal: { rows: 40, columns: 160 } as unknown as Terminal, demo: false, layout: "board", onQuit: () => {} });
    };
    const bare = make(undefined);
    assert.doesNotMatch(screen(bare), /A autopilot/);
    bare.handleInput("A");
    assert.match(screen(bare), /The autopilot runs in the repo's daemon; this board has none/);

    const app = make({
      passes: () => passes,
      preview: async () => assert.fail("not asked"),
      start: async () => assert.fail("not asked"),
      act: async (action: string, id: string) => {
        acted.push(`${action} ${id}`);
        return passes[0]!;
      },
    });
    assert.match(screen(app).split("\n")[1]!, /⟳ autopilot calc · 0 merged · #abc {2}A$/);
    assert.match(screen(app), /│◆ autopilot calc · p1 +│[^\n]*\n│⟳ running · 0 merged · #abc +│[^\n]*\n│at most 10 · until \d\d:\d\d +│[^\n]*\n│ +\[A\] watch│/);
    app.handleInput("A");
    assert.match(screen(app), /01 Add: running as #abc/);
    assert.match(screen(app), /⏎ run {2}x stop {2}esc back/, "no new pass while one runs, no take-over");
    app.handleInput("m");
    assert.doesNotMatch(screen(app), /Merge/);
    app.handleInput("x");
    assert.match(dialog(app), /Stop pass p1 over calc\? Its active run is cancelled and stays on the board/);
    app.handleInput("y");
    await until(() => acted.length === 1, "stop");
    assert.deepEqual(acted, ["stop p1"]);

    assert.match(screen(app), /✓ Pass p1 stopped/);
    (app as unknown as { message?: unknown }).message = undefined;
    passes = [{ ...running, status: "stopped", reason: "stopped by the user", current: "abc" }];
    runOnBoard = "cancelled";
    assert.match(screen(app), /⏎ run {2}r resume {2}d discard pass and #abc {2}esc back/, "no take-over while its run is on the board, d drops both");
    app.handleInput("d");
    assert.match(dialog(app), /Run abc \(.*cancelled\) goes too: its worktree .* are deleted\. Delete auto\/calc-x with its 0 merged ticket\(s\)/);
    app.handleInput("n");
    runOnBoard = undefined;
    assert.match(screen(app), /r resume {2}d discard {2}s new pass {2}esc back/, "merged nothing: no take-over, a new pass discards it");
    app.handleInput("m");
    assert.match(screen(app), /✗ Pass p1 merged no ticket: nothing to take over; d discards it, s starts a new one/);
    assert.doesNotMatch(screen(app), /Merge autopilot branch/, "no dialog for a merge that cannot work");
    (app as unknown as { message?: unknown }).message = undefined;
    assert.doesNotMatch(screen(app), /⏎ run/, "its run is gone");
    app.handleInput("r");
    assert.match(dialog(app), /Resume pass p1 over calc \(stopped by the user\)\?/);
    app.handleInput("y");
    app.handleInput("d");
    assert.match(dialog(app), /Delete auto\/calc-x with its 0 merged ticket\(s\), without merging\? The tickets stay open\./);
    app.handleInput("n");
    await until(() => acted.length === 2, "resume");
    assert.deepEqual(acted, ["stop p1", "resume p1"]);
    app.handleInput("\x1b");
    assert.match(screen(app), /│⏸ stopped · 0 merged +│[^\n]*\n│stopped by the user +│[^\n]*\n│ +\[A\] resume or start anew│/);
    passes = [{ ...passes[0]!, tickets: [{ id: "calc/01", number: "01", title: "Add", path: "", result: "merged", run: "abc" }] }];
    assert.match(screen(app), /│⏸ stopped · 1 merged +│[^\n]*\n│stopped by the user +│[^\n]*\n│ +\[A\] resume or take over│/);
    (app as unknown as { message?: unknown }).message = undefined;
    app.handleInput("A");
    assert.match(screen(app), /r resume {2}m merge {2}p PR {2}d discard {2}esc back/, "merged a ticket: no new pass until it is taken over");
    app.handleInput("p");
    assert.match(dialog(app), /Push auto\/calc-x \(1 ticket\(s\)\) and open a pull\/merge request into main, listing its tickets\?/);
    app.handleInput("y");
    await until(() => acted.length === 3, "deliver");
    assert.equal(acted[2], "deliver p1");
  });
});

describe("delivering a pass as a pull request", () => {
  const bin = join(root, "bin");
  const log = join(root, "gh.log");
  const savedPath = process.env.PATH;
  before(() => {
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
echo "gh $*" >> "${log}"
case "$1 $2" in
  "auth status") exit \${FAKE_AUTH_EXIT:-0} ;;
  "pr list") echo "[]" ;;
  "pr create")
    while [ $# -gt 0 ]; do [ "$1" = "--body-file" ] && cp "$2" "${log}.body"; shift; done
    # FAKE_GO: wait for that file, to look at the pass while it is being delivered
    if [ -n "$FAKE_GO" ]; then while [ ! -f "$FAKE_GO" ]; do sleep 0.05; done; fi
    echo "https://github.com/o/app/pull/9" ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${savedPath}`;
    const origin = join(root, "github", "app.git");
    mkdirSync(origin, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", origin]);
    git("remote", "add", "origin", origin);
    git("push", "-q", "origin", "main");
  });
  after(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_AUTH_EXIT;
  });

  it("board_auto_deliver pushes the branch and opens a request listing the tickets; they wait while it is open", async () => {
    await call("board_auto_start", { feature: "api" });
    const pass = await settled(daemon.auto.list().find((p) => p.feature === "api")!.id);
    assert.equal(pass.status, "finished");
    const main = git("rev-parse", "main");

    process.env.FAKE_AUTH_EXIT = "1";
    await assert.rejects(call("board_auto_deliver", { pass: pass.id }), new RegExp(`^Error: Could not deliver pass ${pass.id}: gh is not logged in \\(gh auth login\\)$`));
    delete process.env.FAKE_AUTH_EXIT;
    assert.equal(daemon.auto.get(pass.id)!.closed, undefined, "unchanged");
    assert.equal(git("branch", "--list", pass.branch).trim(), pass.branch);
    assert.equal(git("worktree", "list").split("\n").length, 1, "the short-lived worktree is gone");

    // while it is being delivered, nothing else may touch the pass
    const go = join(root, "go");
    process.env.FAKE_GO = go;
    const asked: string[] = [];
    const delivering = call("board_auto_deliver", { pass: pass.id }, confirming(true, asked));
    const start = Date.now();
    while (!readFileSync(log, "utf8").includes("gh pr create")) {
      if (Date.now() - start > 20_000) throw new Error("no pr create");
      await new Promise((r) => setTimeout(r, 25));
    }
    try {
      for (const action of [daemon.auto.merge, daemon.auto.discard, daemon.auto.deliver, daemon.auto.resume]) {
        await assert.rejects(action.call(daemon.auto, pass.id), new RegExp(`Pass ${pass.id} is being delivered as a pull/merge request; wait until that is done`), action.name);
      }
    } finally {
      writeFileSync(go, "");
      delete process.env.FAKE_GO;
    }
    assert.equal(await delivering, `Delivered ${pass.branch} (1 ticket(s)) on app as https://github.com/o/app/pull/9; merge it there.`);
    assert.equal(asked[0], `Deliver autopilot branch as PR?\napp: Push ${pass.branch} to origin and open a pull/merge request into main, then delete the local branch. Its tickets:\n  01 Get`);
    assert.match(readFileSync(log, "utf8"), new RegExp(`gh pr create --base main --head ${pass.branch} --title Autopilot: api \\(1 ticket\\(s\\)\\) --body-file`));
    const body = readFileSync(`${log}.body`, "utf8");
    assert.match(body, new RegExp(`^Autopilot pass ${pass.id} over api, by agent-fab: 1 ticket\\(s\\), each implemented, checked and reviewed`));
    assert.match(body, /\n- 01 Get \(`\.scratch\/api\/issues\/01-get\.md`\)\n/);
    assert.match(git("ls-remote", "--heads", "origin", pass.branch), new RegExp(`refs/heads/${pass.branch}$`), "pushed");
    assert.equal(git("branch", "--list", pass.branch), "", "the local branch is gone");
    assert.equal(git("rev-parse", "main"), main, "nothing merged locally");
    assert.equal(git("worktree", "list").split("\n").length, 1);
    assert.match(await call("board_status", {}), new RegExp(`pass ${pass.id} api: delivered as https://github.com/o/app/pull/9, 1 merged`));
    await assert.rejects(call("board_auto_merge", { pass: pass.id }), /was delivered already/);

    // while the request is open, a new pass does not run its tickets again
    assert.match(
      await call("board_auto_start", { feature: "api" }),
      new RegExp(`^Nothing for the autopilot in api on app: no ready ticket\\.\\n {2}01 Get: in the request of pass ${pass.id} \\(https://github.com/o/app/pull/9\\), not merged into main yet$`),
    );
    // closed without merging, and pruned: the ticket is ready again
    git("update-ref", "-d", `refs/remotes/origin/${pass.branch}`);
    assert.deepEqual((await daemon.auto.preview("api")).order.map((t) => t.id), ["api/01"]);
  });
});

describe("a daemon without the autopilot", () => {
  it("is named as older instead of answering Unknown method", async () => {
    const path = join(root, "old.sock");
    const server = createServer((socket) =>
      socket.on("data", (data) => {
        for (const line of data.toString().split("\n").filter(Boolean)) {
          const { id, method } = JSON.parse(line) as { id: number; method: string };
          socket.write(`${JSON.stringify({ id, error: { message: `Unknown method: ${method}` } })}\n`);
        }
      }),
    );
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const client = await BoardClient.connect(path);
    try {
      await assert.rejects(client.autoPreview("calc"), /^Error: This board's daemon runs an agent-fab without the autopilot: agent-fab stop \(once no run is active\), then agent-fab/);
      assert.deepEqual(await client.autoList(), []);
    } finally {
      client.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("keepAwake", () => {
  /** A fake caffeinate: records its arguments and whether it was killed */
  const fakeSpawn = (started: { args: string[]; killed: boolean }[]) => (command: string, args: string[]) => {
    assert.equal(command, "caffeinate");
    const entry = { args, killed: false };
    started.push(entry);
    const child = new EventEmitter() as ChildProcess;
    child.kill = () => {
      entry.killed = true;
      return true;
    };
    return child;
  };
  const fakePilot = () => {
    const listeners = new Set<() => void>();
    const pilot = { active: undefined as unknown, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)) };
    return { pilot, set: (active: boolean) => ((pilot.active = active ? {} : undefined), listeners.forEach((l) => l())) };
  };

  it("runs caffeinate -i -w <pid> on macOS while a pass runs, and only then", () => {
    const started: { args: string[]; killed: boolean }[] = [];
    const { pilot, set } = fakePilot();
    const stop = keepAwake(pilot as never, { platform: "darwin", setting: undefined, spawn: fakeSpawn(started) });
    set(false);
    assert.equal(started.length, 0);
    set(true);
    set(true);
    assert.deepEqual(started, [{ args: ["-i", "-w", String(process.pid)], killed: false }], "one caffeinate for the pass");
    set(false);
    assert.equal(started[0]!.killed, true);
    set(true);
    stop();
    assert.equal(started.length, 2);
    assert.equal(started[1]!.killed, true, "stopping the daemon ends it too");
  });

  it("tries caffeinate once when it cannot start", () => {
    let spawned = 0;
    const { pilot, set } = fakePilot();
    const logged: string[] = [];
    const failing = () => {
      spawned++;
      const child = new EventEmitter() as ChildProcess;
      child.kill = () => true;
      queueMicrotask(() => child.emit("error", new Error("spawn caffeinate ENOENT")));
      return child;
    };
    keepAwake(pilot as never, { platform: "darwin", spawn: failing, log: (m) => logged.push(m) });
    set(true);
    return new Promise<void>((resolve) =>
      setImmediate(() => {
        set(true);
        set(false);
        set(true);
        assert.equal(spawned, 1);
        assert.ok(logged.includes("caffeinate: spawn caffeinate ENOENT; the Mac may sleep during the autopilot"));
        resolve();
      }),
    );
  });

  it("does nothing elsewhere or with AGENT_FAB_CAFFEINATE=0", () => {
    for (const options of [{ platform: "linux" as const }, { platform: "darwin" as const, setting: "0" }]) {
      const started: { args: string[]; killed: boolean }[] = [];
      const { pilot, set } = fakePilot();
      keepAwake(pilot as never, { ...options, spawn: fakeSpawn(started) });
      set(true);
      assert.equal(started.length, 0);
    }
  });
});

