// The board: its shared state, its keys and what is on the screen. Each view's keys and actions live
// in its own module; the core keeps the shared state and passes the keys on. It draws lines of text
// with colours; the screen (src/ui/, OpenTUI) shows them, and draws the live log and the diffs itself
// in the place the board leaves for them. Nothing here needs a terminal, so the tests run it as it is.

import { homedir } from "node:os";
import { join, relative } from "node:path";
import { readBoardConfig } from "../board/config.ts";
import { Backlog, type Ticket, runForTicket } from "../board/backlog.ts";
import type { Board } from "../board/board.ts";
import { closedAs, SavedRuns } from "../board/saved-runs.ts";
import { BOARD_DIR, legacyWorkflowFiles } from "../board/manager.ts";
import { prUrlOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { loadWorkflowFile } from "../workflow/load.ts";
import { handleAutopilotInput, renderAutopilot } from "./autopilot-view.ts";
import { BoardStatusReporter } from "./board-status.ts";
import { renderBesideRun, renderDetail, handleDetailInput } from "./detail-view.ts";
import type { Dialog } from "./dialogs.ts";
import { handleDiffInput, renderDiff } from "./diff-view.ts";
import { c, fit, overlay } from "./draw.ts";
import type { BoardHost } from "./host.ts";
import { Input } from "./input.ts";
import { matchesKey } from "./keys.ts";
import { handleBoardInput } from "./list-input.ts";
import {
  checksOf,
  currentLine,
  heldLabel,
  passes,
  plan,
  rows,
  selectListRow,
  syncListSelection,
} from "./list-state.ts";
import { type ListRow, lastEvent, listKeys, listRowAt, listWindow, renderList, rowFeature, rowRun, selectable } from "./list-view.ts";
import { planLine, planLines } from "./plan-view.ts";
import { confirmQuit, offerResume } from "./run-actions.ts";
import { renderTicket, handleTicketInput } from "./ticket-view.ts";
import { SPLIT_MIN_WIDTH, type Pane, type Screen, type Terminal, type View } from "./view-types.ts";
import { CURRENT, formatVersion } from "../version.ts";
import {
  SAVED_LOG_BOTTOM,
  WATCH_BOTTOM,
  WATCH_TOP,
  handleSavedLogInput,
  handleWatchInput,
  renderWatch,
} from "./watch-view.ts";

export type { Body, Pane, Screen, Terminal } from "./view-types.ts";

export interface AppOptions {
  manager: Board;
  tui: { requestRender(): void };
  terminal: Terminal;
  pane?: Pane;
  demo: boolean;
  /** q: quit; with onStop (the runs live in the daemon) q only disconnects */
  onQuit: () => void;
  /** Q: stop the daemon, which interrupts and saves its active runs; only for a daemon's board */
  onStop?: () => void;
  /** The repo's tickets; default: the ticket files under .scratch in the manager's repo */
  backlog?: Backlog;
  /** Open a shell in the run's box and keep the board out of the way until it ends */
  onShell?: (runId: string) => Promise<void>;
}

const NO_PANE: Pane = { scrollBy() {}, scrollTo() {}, page: 10, below: 0, toFile() {}, toggleSplit() {} };

/** Whether the list shows zebra lines: on unless .board/config.json says "zebra": false (an invalid file shows them) */
function zebraOn(repo: string): boolean {
  try {
    return readBoardConfig(repo).zebra !== false;
  } catch {
    return true;
  }
}

export class BoardApp implements BoardHost {
  readonly manager: Board;
  readonly tui: AppOptions["tui"];
  readonly terminal: Terminal;
  readonly pane: Pane;
  readonly demo: boolean;
  /** The list's background on every other line and the selected one: .board/config.json zebra, read on opening */
  private readonly zebra: boolean;
  readonly onQuit: () => void;
  readonly onStop: (() => void) | undefined;
  readonly onShell: ((runId: string) => Promise<void>) | undefined;
  readonly backlog: Backlog;
  /** The runs that left the board, for the tickets they did; the demo has none */
  readonly saved: SavedRuns | undefined;
  /** t: each feature's done tickets below their line */
  allDone = false;
  /** Features folded or unfolded by hand in the list (space) */
  readonly folds = new Map<string, boolean>();
  /** Tickets checked in the list (space) for an autopilot pass over just these */
  readonly checks = new Set<string>();
  /** Position of the selected line in the list, so the neighbour takes over when that line leaves */
  listIndex = 0;
  /** First line of the list shown last time: it stays while the selected line is in view */
  private listTop = 0;
  view: View = { kind: "board" };
  dialog: Dialog | undefined;
  selectedId: string | undefined;
  filter = "";
  filterActive = false;
  /** v: the details of the selected line beside the list */
  split = false;
  readonly steerInput = new Input();
  /** The board's status for the terminal, e.g. Herdr's agent list (see board-status.ts) */
  private readonly status: BoardStatusReporter;
  private message: { text: string; level: "info" | "error"; until: number } | undefined;

  constructor(options: AppOptions) {
    this.manager = options.manager;
    this.zebra = zebraOn(this.manager.repo);
    this.tui = options.tui;
    this.terminal = options.terminal;
    this.pane = options.pane ?? NO_PANE;
    this.demo = options.demo;
    this.onQuit = options.onQuit;
    this.onStop = options.onStop;
    this.onShell = options.onShell;
    this.backlog = options.backlog ?? new Backlog(this.manager.repo, { noGit: this.demo });
    this.saved = this.demo ? undefined : new SavedRuns(this.manager.repo);
    // ?.: headless terminals (snapshot script, tests) have neither
    this.status = new BoardStatusReporter({
      setProgramStatus: (s) => this.terminal.setProgramStatus?.(s),
      setTitle: (t) => this.terminal.setTitle?.(t),
    });
    const unreadable = this.manager.unreadableRuns?.() ?? [];
    if (unreadable.length > 0) {
      const list = unreadable.map((u) => `${u.file} (${u.error})`).join("; ");
      this.warn(`Could not read run file${unreadable.length === 1 ? "" : "s"}: ${list}`);
    }
    const legacy = legacyWorkflowFiles(join(this.manager.repo, BOARD_DIR));
    if (legacy.length > 0) {
      const list = legacy.map((file) => {
        const rel = relative(this.manager.repo, file);
        return `${rel} (rename to ${rel.replace(/\.fabro$/, ".dot")})`;
      });
      this.warn(`Workflow files ending in .fabro are no longer loaded: ${list.join("; ")}. Rename them to .dot.`);
    }
  }

  /** A warning from outside the board (e.g. at start), shown like an error message */
  warn(text: string): void {
    this.notify(text, "error");
  }

  notify(text: string, level: "info" | "error" = "info"): void {
    this.message = { text, level, until: Date.now() + (level === "error" ? 8000 : 4000) };
    this.tui.requestRender();
  }

  async attempt(action: () => Promise<unknown>, success?: string): Promise<void> {
    try {
      await action();
      if (success) this.notify(success);
    } catch (err) {
      this.notify((err as Error).message, "error");
    }
    this.tui.requestRender();
  }

  shell(runId: string): void {
    const open = this.onShell;
    if (!open) {
      this.notify("This board cannot open a shell in a box", "error");
      return;
    }
    void this.attempt(() => open(runId));
  }

  /** What became of a run that left the board */
  becameOf(run: RunState): string {
    return closedAs(run) === "delivered" ? `delivered as ${prUrlOf(run) ?? "a pull/merge request"}` : `merged into ${run.baseBranch}`;
  }

  /** The ticket a run works on or did, if its file is there */
  ticketOf(run: RunState): Ticket | undefined {
    return run.inputs.ticket ? this.backlog.all().find((t) => t.path === run.inputs.ticket) : undefined;
  }

  /** On start: offer to resume interrupted runs */
  offerResume(): void {
    offerResume(this);
  }

  // ---------------------------------------------------------------- Input

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      confirmQuit(this);
      this.tui.requestRender();
      return;
    }
    if (this.dialog) {
      this.dialog.handleInput(data);
      this.tui.requestRender();
      return;
    }
    switch (this.view.kind) {
      case "board":
        handleBoardInput(this, data);
        break;
      case "detail":
        handleDetailInput(this, data, this.view);
        break;
      case "watch":
        handleWatchInput(this, data, this.view);
        break;
      case "savedLog":
        handleSavedLogInput(this, data, this.view);
        break;
      case "diff":
        handleDiffInput(this, data, this.view);
        break;
      case "ticket":
        handleTicketInput(this, data, this.view);
        break;
      case "autopilot":
        handleAutopilotInput(this, data, this.view);
        break;
    }
    this.tui.requestRender();
  }

  /** Whether a click in this column is one on the list */
  onList(column: number): boolean {
    return !this.dialog && this.view.kind === "board" && column < this.listWidth();
  }

  /** A click: it selects a line of the list, and opens the one that is selected already */
  click(column: number, row: number): void {
    if (!this.onList(column)) return;
    const list = rows(this);
    const index = syncListSelection(this, list);
    const at = listRowAt(list, index, row, this.listWidth(), this.terminal.rows, this.listTop);
    if (at === undefined || !selectable(list[at]!)) return;
    if (at === index && this.selectedId !== undefined) this.handleInput("\r");
    else selectListRow(this, list, at);
    this.tui.requestRender();
  }

  /** The mouse wheel: as the arrow keys; the log and the diff scroll by three lines */
  wheel(direction: 1 | -1, column = 0): void {
    // in a dialog it scrolls the plan and leaves the selected option alone
    if (this.dialog) this.dialog.handleInput(direction < 0 ? "\u001b[1;2A" : "\u001b[1;2B");
    else if (this.view.kind === "watch" || this.view.kind === "savedLog" || this.view.kind === "diff" || (this.view.kind === "board" && this.besideList() && column >= this.listWidth())) this.pane.scrollBy(direction * 3);
    else if (!this.filterActive) this.handleInput(direction < 0 ? "\u001b[A" : "\u001b[B");
    this.tui.requestRender();
  }

  /** Pasted text: for a text field only, never as keys; lines stay in the notes dialog */
  paste(text: string): void {
    const cleaned = text.replace(/\p{Control}/gu, (ch) => ("\r\n\t".includes(ch) ? ch : ""));
    if (!cleaned.trim()) return;
    if (this.dialog) this.dialog.paste?.(cleaned);
    else if (this.view.kind === "watch") this.steerInput.handleInput(cleaned.trimEnd());
    else if (this.view.kind === "board" && this.filterActive) this.filter += cleaned.replace(/[\r\n\t]+/g, " ").trimEnd();
    this.tui.requestRender();
  }

  // ---------------------------------------------------------------- Rendering

  /** The run whose log the watch view keeps up to date (Board.watch), and how to stop that */
  private watching: { runId: string; stop: () => void } | undefined;

  private syncWatch(): void {
    // beside the list only a working run shows its log
    const beside = this.view.kind === "board" && this.besideList() ? rowRun(currentLine(this)) : undefined;
    const runId = this.view.kind === "watch" ? this.view.runId : beside?.status === "running" ? beside.id : undefined;
    if (this.watching?.runId === runId) return;
    this.watching?.stop();
    this.watching = runId ? { runId, stop: this.manager.watch(runId) } : undefined;
  }

  /** The screen as text alone, with a dialog over it and the log's or diff's place empty */
  render(width: number): string[] {
    const { lines, dialog } = this.screen(width);
    return dialog ? overlay(lines, dialog, width) : lines;
  }

  screen(width: number): Screen {
    const height = Math.max(10, this.terminal.rows);
    const now = Date.now();
    this.syncWatch();
    this.status.update(this.manager.list());
    let lines: string[];
    let body: Screen["body"];
    switch (this.view.kind) {
      case "board": {
        // tickets are files: read them again every few seconds, redraw when they changed
        this.backlog.refreshIfStale(() => this.tui.requestRender());
        if (this.besideList()) ({ lines, body } = this.renderBeside(width, height, now));
        else lines = this.renderListView(width, height, now);
        break;
      }
      case "detail": {
        const past = this.view.past?.run;
        const run = past ?? this.manager.get(this.view.runId)?.state;
        if (!run) {
          this.view = { kind: "board" };
          return this.screen(width);
        }
        if (this.view.follow) this.view.stageIndex = Math.max(0, run.history.length - 1);
        lines = renderDetail(
          {
            run,
            stageIndex: this.view.stageIndex,
            scroll: this.view.scroll,
            unvisited: this.unvisited(run.workflowPath, run.visits),
            now,
            ...(this.ticketOf(run) ? { ticket: true } : {}),
            ...(past ? { past: this.becameOf(past) } : {}),
          },
          width,
          height,
        );
        break;
      }
      case "watch": {
        const managed = this.manager.get(this.view.runId);
        if (!managed) {
          this.view = { kind: "board" };
          return this.screen(width);
        }
        lines = renderWatch(
          {
            run: managed.state,
            below: this.pane.below,
            inputLine: this.steerInput.render(Math.max(1, width - 14)),
            mode: this.view.mode,
            canSteer: this.manager.canSteer(this.view.runId),
            now,
          },
          width,
          height,
        );
        body = { left: 1, top: WATCH_TOP, width: width - 1, height: height - WATCH_TOP - WATCH_BOTTOM, content: { kind: "log", run: managed.state, log: managed.log } };
        break;
      }
      case "savedLog": {
        lines = renderWatch(
          {
            run: this.view.run,
            below: this.pane.below,
            inputLine: "",
            mode: "steer",
            canSteer: false,
            now,
            readOnly: true,
            ...(this.view.past ? { past: this.view.past } : {}),
          },
          width,
          height,
        );
        body = {
          left: 1,
          top: WATCH_TOP,
          width: width - 1,
          height: height - WATCH_TOP - SAVED_LOG_BOTTOM,
          content: { kind: "log", run: this.view.run, log: this.view.log },
        };
        break;
      }
      case "diff":
        lines = renderDiff(this, this.view, width, height);
        body = { left: 1, top: 2, width: width - 1, height: height - 3, content: { kind: "diff", text: this.view.text } };
        break;
      case "ticket": {
        this.backlog.refreshIfStale(() => this.tui.requestRender());
        const ticket = this.backlog.get(this.view.ticketId);
        if (!ticket) {
          this.view = { kind: "board" };
          return this.screen(width);
        }
        lines = renderTicket(ticket, this.backlog.all(), this.view, width, height, runForTicket(ticket, this.manager.list()), heldLabel(this, ticket.id));
        break;
      }
      case "autopilot":
        lines = renderAutopilot(passes(this), this.view, width, height, (id) => this.manager.get(id) !== undefined);
        break;
    }

    // a message stands for a while in place of the keys; the list has it in place of its ticker, so the keys stay
    const toast = this.toast(now);
    if (toast && this.view.kind !== "board") lines[lines.length - 1] = fit(` ${toast}`, width);

    return { lines: lines.slice(0, height), ...(body && body.height > 0 ? { body } : {}), ...(this.dialog ? { dialog: this.dialog.render(width, height) } : {}) };
  }

  // ---------------------------------------------------------------- List and details side by side

  private besideList(): boolean {
    return this.split && this.terminal.columns >= SPLIT_MIN_WIDTH;
  }

  private listWidth(): number {
    return this.besideList() ? Math.floor(this.terminal.columns * 0.55) : this.terminal.columns;
  }

  private renderBeside(width: number, height: number, now: number): Pick<Screen, "lines" | "body"> {
    const left = this.listWidth();
    const room = width - left - 2;
    const list = this.renderListView(left, height, now);
    const row = currentLine(this);
    const past = rowRun(row) ? undefined : this.pastBeside(row);
    const run = rowRun(row) ?? past;
    let right: string[] = [];
    let body: Screen["body"];
    if (run) {
      const model = { run, unvisited: this.unvisited(run.workflowPath, run.visits), now, ...(past ? { past: this.becameOf(past) } : {}) };
      const beside = renderBesideRun(model, room, height - 1);
      right = beside.lines;
      if (beside.log) body = { left: left + 3, top: right.length, width: room - 1, height: Math.max(1, height - right.length - 1), content: { kind: "log", run, log: this.manager.get(run.id)?.log ?? [] } };
    } else if (row?.kind === "ticket") {
      right = renderTicket(row.ticket, this.backlog.all(), { scroll: 0 }, room, height, undefined, heldLabel(this, row.ticket.id));
    } else if (row?.kind === "feature" && row.pass) {
      const at = passes(this).findIndex((p) => p.id === row.pass!.id);
      right = renderAutopilot(passes(this), { selected: Math.max(0, at), scroll: 0 }, room, height, (id) => this.manager.get(id) !== undefined);
    } else if (rowFeature(row)) {
      const feature = rowFeature(row)!;
      right = planLines(plan(this, feature, checksOf(this, feature)), room);
    }
    const lines = list.map((l, i) => `${l}${c.darkGray("│")} ${fit(right[i] ?? "", room)}`);
    // the keys have the whole width: the list's, as its line is the one they work on
    lines[height - 1] = fit(c.gray(this.keys(row)), width);
    return { lines, ...(body ? { body } : {}) };
  }

  /** The saved run last shown beside the list: the board draws many times a second, and it no longer changes */
  private besidePast: { id: string; run: RunState | undefined } | undefined;

  /** The run that did a merged or done ticket, from its saved file */
  private pastBeside(row: ListRow | undefined): RunState | undefined {
    if (row?.kind !== "ticket" || !row.past) return undefined;
    if (this.besidePast?.id !== row.past.id) this.besidePast = { id: row.past.id, run: this.saved?.read(row.past.id) };
    return this.besidePast.run;
  }

  private keys(row: ListRow | undefined): string {
    return listKeys(row, { hasAutopilot: this.manager.autopilot !== undefined, daemon: this.onStop !== undefined, onBoard: (id) => this.manager.get(id) !== undefined, checked: this.checks.size, canSplit: this.terminal.columns >= SPLIT_MIN_WIDTH });
  }

  /** The line above the keys: what a pass over the checked tickets would run, else the last event */
  private ticker(now: number): string {
    const [first] = this.checks;
    const feature = first?.slice(0, first.lastIndexOf("/"));
    if (!feature || checksOf(this, feature).length < this.checks.size) return lastEvent(this.manager.list(), passes(this), now);
    return planLine(plan(this, feature, [...this.checks]));
  }

  /** The message while it lasts, as a line; it goes once its time is up */
  private toast(now: number): string | undefined {
    if (!this.message || this.message.until <= now) {
      this.message = undefined;
      return undefined;
    }
    const color = this.message.level === "error" ? c.red : c.green;
    return color(`${this.message.level === "error" ? "✗" : "✓"} ${this.message.text}`);
  }

  private renderListView(width: number, height: number, now: number): string[] {
    const list = rows(this);
    const selected = syncListSelection(this, list);
    [this.listTop] = listWindow(list.length, selected, width, height, this.listTop);
    return renderList(
      {
        runs: this.manager.list(),
        repoLabel: this.demo ? "simulated runs, no pi, no tokens" : this.manager.repo.replace(homedir(), "~"),
        demo: this.demo,
        sandbox: this.manager.sandbox ?? "none",
        sandboxHosts: this.manager.sandboxHosts,
        models: this.manager.models,
        version: formatVersion(CURRENT.version, CURRENT.commit),
        filter: this.filter,
        filterActive: this.filterActive,
        rows: list,
        selected,
        now,
        keys: this.keys(list[selected]),
        ticker: this.toast(now) ?? this.ticker(now),
        zebra: this.zebra,
        top: this.listTop,
      },
      width,
      height,
    );
  }

  private unvisitedCache = new Map<string, string[]>();

  private unvisited(workflowPath: string, visits: Record<string, number>): string[] {
    let ids = this.unvisitedCache.get(workflowPath);
    if (!ids) {
      try {
        const wf = loadWorkflowFile(workflowPath).workflow;
        ids = wf ? [...wf.nodes.keys()] : [];
      } catch {
        // a saved run outlives its workflow file
        ids = [];
      }
      this.unvisitedCache.set(workflowPath, ids);
    }
    return ids.filter((id) => !visits[id]);
  }
}
