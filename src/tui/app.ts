// The TUI application: one component that draws the list (or the kanban board behind v), detail,
// watch or diff depending on the view and overlays dialogs. Rendered with pi-tui on the alternate
// screen.

import { Input, type Component, type Focusable, type Terminal, type TUI, matchesKey } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { readBoardConfig } from "../board/config.ts";
import { Backlog, TICKET_WORKFLOW, type Ticket, deliveredTicket, runForTicket, ticketStartBlocker } from "../board/backlog.ts";
import { BOARD_COLUMNS } from "../board/columns.ts";
import type { Board, MaybePromise } from "../board/board.ts";
import { closedAs, SavedRuns } from "../board/saved-runs.ts";
import { nextBudget } from "../board/manager.ts";
import { prUrlOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { mergedRunDiff } from "../exec/git.ts";
import { DEFAULT_FEATURE, createTicket, parseBlockers, splitList, ticketFeatures } from "../board/new-ticket.ts";
import { loadWorkflowFile } from "../workflow/load.ts";
import { type BoardModel, groupCards, renderBoard } from "./board-view.ts";
import { type ListRow, buildRows, featureId, findRow, lastEvent, listKeys, nextWanting, renderList, rowFeature, rowRun, selectable, stepRow } from "./list-view.ts";
import { renderDetail } from "./detail-view.ts";
import { renderTicket } from "./ticket-view.ts";
import { autopilotBadge, heldByPass, openPass, orderBacklog, passKeys, renderAutopilot } from "./autopilot-view.ts";
import { type AutoAction, type AutoPass, type AutoStartOptions, choiceBlocker, describePlan, emptyPass, heldTickets, plannedTickets } from "../board/auto.ts";
import { BoardStatusReporter } from "./board-status.ts";
import { type Selection, moveColumn, moveRow, syncSelection } from "./selection.ts";
import { ConfirmDialog, type Dialog, InputDialog, NewRunDialog, NewTicketDialog, QuestionDialog } from "./dialogs.ts";
import { c, fit, overlay, sanitize, spread, wrapText } from "./draw.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import { renderWatch } from "./watch-view.ts";

type View =
  | { kind: "board" }
  /** `past`: the saved run of a ticket, which left the board; it is only looked at */
  | { kind: "detail"; runId: string; stageIndex: number; scroll: number; follow: boolean; past?: { run: RunState; ticketId: string } }
  | { kind: "watch"; runId: string; scrollBack: number; mode: "steer" | "followUp" }
  /** `back`: the view esc returns to instead of the board */
  | { kind: "diff"; runId: string; lines: string[]; scroll: number; back?: Extract<View, { kind: "detail" }> }
  | { kind: "ticket"; ticketId: string; scroll: number; back?: Extract<View, { kind: "detail" }> }
  | { kind: "autopilot"; selected: number; scroll: number };

export interface AppOptions {
  manager: Board;
  tui: TUI;
  terminal: Terminal;
  demo: boolean;
  /** q: quit; with onStop (the runs live in the daemon) q only disconnects */
  onQuit: () => void;
  /** Q: stop the daemon, which interrupts and saves its active runs; only for a daemon's board */
  onStop?: () => void;
  /** Tickets for the backlog column; default: the ticket files under .scratch in the manager's repo */
  backlog?: Backlog;
  /** The main view: the list (default) or the kanban board; v switches */
  layout?: "list" | "board";
}

/** Whether the list shows zebra lines: on unless .board/config.json says "zebra": false (an invalid file shows them) */
function zebraOn(repo: string): boolean {
  try {
    return readBoardConfig(repo).zebra !== false;
  } catch {
    return true;
  }
}

export class BoardApp implements Component, Focusable {
  focused = false;
  private readonly manager: Board;
  private readonly tui: TUI;
  private readonly terminal: Terminal;
  private readonly demo: boolean;
  /** The list's background on every other line and the selected one: .board/config.json zebra, read on opening */
  private readonly zebra: boolean;
  private readonly onQuit: () => void;
  private readonly onStop: (() => void) | undefined;
  private readonly backlog: Backlog;
  /** The runs that left the board, for the tickets they did; the demo has none */
  private readonly saved: SavedRuns | undefined;
  /** t: every done ticket in the backlog, not only the recent ones; in the list: each feature's done tickets */
  private allDone = false;
  /** The main view; v switches between the list and the kanban board */
  private layout: "list" | "board";
  /** Features folded or unfolded by hand in the list (space) */
  private readonly folds = new Map<string, boolean>();
  /** Tickets checked in the list (space) for an autopilot pass over just these */
  private readonly checks = new Set<string>();
  /** Position of the selected line in the list, so the neighbour takes over when that line leaves */
  private listIndex = 0;
  private view: View = { kind: "board" };
  private dialog: Dialog | undefined;
  private selectedId: string | undefined;
  private selectedColumn = 0;
  /** Position of the selected card in its column (see selection.ts) */
  private selectedRow = 0;
  private filter = "";
  private filterActive = false;
  private readonly steerInput = new Input({ prompt: "" });
  /** The board's status for the terminal, e.g. Herdr's agent list (see board-status.ts) */
  private readonly status: BoardStatusReporter;
  private message: { text: string; level: "info" | "error"; until: number } | undefined;

  constructor(options: AppOptions) {
    this.manager = options.manager;
    this.zebra = zebraOn(this.manager.repo);
    this.tui = options.tui;
    this.terminal = options.terminal;
    this.demo = options.demo;
    this.onQuit = options.onQuit;
    this.onStop = options.onStop;
    this.backlog = options.backlog ?? new Backlog(this.manager.repo, { noGit: this.demo });
    this.saved = this.demo ? undefined : new SavedRuns(this.manager.repo);
    this.layout = options.layout ?? "list";
    this.steerInput.focused = true;
    // ?.: headless terminals (snapshot script, tests) have neither
    this.status = new BoardStatusReporter({
      setProgramStatus: (s) => this.terminal.setProgramStatus?.(s),
      setTitle: (t) => this.terminal.setTitle?.(t),
    });
  }

  invalidate(): void {}

  /** A warning from outside the board (e.g. at start), shown like an error message */
  warn(text: string): void {
    this.notify(text, "error");
  }

  private notify(text: string, level: "info" | "error" = "info"): void {
    this.message = { text, level, until: Date.now() + (level === "error" ? 8000 : 4000) };
    this.tui.requestRender();
  }

  private async attempt(action: () => Promise<unknown>, success?: string): Promise<void> {
    try {
      await action();
      if (success) this.notify(success);
    } catch (err) {
      this.notify((err as Error).message, "error");
    }
    this.tui.requestRender();
  }

  // ---------------------------------------------------------------- Selection on the board

  private grouped() {
    return groupCards(this.manager.list(), this.backlogColumn(), this.filter);
  }

  /** The backlog column: open tickets, those an open autopilot pass merged, then the done ones */
  private backlogColumn(): Ticket[] {
    return orderBacklog(this.backlog.board({ allDone: this.allDone }), heldByPass(this.passes()));
  }

  /** The selected ticket: in the backlog column, or on the list's selected line */
  private selectedTicket(): Ticket | undefined {
    if (this.layout === "list") {
      const row = this.currentLine();
      return row?.kind === "ticket" ? row.ticket : undefined;
    }
    if (BOARD_COLUMNS[this.selectedColumn]?.id !== "backlog" || !this.selectedId) return undefined;
    return this.backlog.get(this.selectedId);
  }

  /** The feature of the selection: of the selected ticket, or of the list's selected line */
  private selectedFeature(): string | undefined {
    return this.layout === "list" ? rowFeature(this.currentLine()) : this.selectedTicket()?.feature;
  }

  // ---------------------------------------------------------------- Selection in the list

  private rows(): ListRow[] {
    this.pruneChecks();
    return buildRows({
      tickets: this.backlog.all(),
      runs: this.manager.list(),
      passes: this.passes(),
      allDone: this.allDone,
      filter: this.filter,
      folds: this.folds,
      checked: this.checks,
      pastRun: (path, run) => this.saved?.forTicket(path, run),
    });
  }

  /** Drop checks a pass could no longer run: done, not ready, a run of their own, merged in a pass */
  private pruneChecks(): void {
    if (this.checks.size === 0) return;
    const runs = this.manager.list();
    const held = heldByPass(this.passes());
    for (const id of this.checks) {
      const t = this.backlog.get(id);
      if (!t || choiceBlocker(t) || runForTicket(t, runs) || held.has(id)) this.checks.delete(id);
    }
  }

  /** space on a ticket's line: check it for a pass, or say why a pass could not run it */
  private toggleCheck(row: Extract<ListRow, { kind: "ticket" }>): void {
    const t = row.ticket;
    if (this.checks.delete(t.id)) return;
    if (!this.manager.autopilot) {
      this.notify("Checked tickets are for the autopilot, which runs in the repo's daemon; this board has none", "error");
      return;
    }
    const why = row.run
      ? `Ticket ${t.number} has run ${row.run.id} (${row.run.status}) of its own: a pass would skip it`
      : row.held
        ? `Ticket ${t.number} is merged in pass ${row.held} already`
        : row.plan
          ? `Ticket ${t.number} is ${row.plan === "next" ? "next" : "planned"} in the running autopilot pass, which runs it in turn`
          : choiceBlocker(t);
    if (why) {
      this.notify(why, "error");
      return;
    }
    this.checks.add(t.id);
    // blocked by a ticket that is neither done nor checked: the pass would skip it
    const missing = t.openBlockers.filter((n) => !this.checks.has(`${t.feature}/${n}`));
    if (missing.length > 0) this.notify(`Ticket ${t.number} waits for ${missing.join(", ")}: check ${missing.length > 1 ? "those" : "it"} too, or the pass skips ${t.number}`);
  }

  /**
   * Keep the list's selection on a line: the same line (a run selected elsewhere finds the line it
   * is on), else the line now at its position. Until a line was selected the first one is, without
   * holding on to it: runs show before the tickets are read, and the top should stay the top.
   */
  private syncListSelection(rows: readonly ListRow[]): number {
    let index = findRow(rows, this.selectedId);
    if (index === -1 && rows.length > 0) {
      index = Math.min(this.selectedId === undefined ? 0 : this.listIndex, rows.length - 1);
      if (!selectable(rows[index]!)) index = stepRow(rows, index, index === rows.length - 1 ? -1 : 1);
    }
    const row = rows[index];
    if (this.selectedId !== undefined) this.selectedId = row?.id;
    this.listIndex = Math.max(0, index);
    return row ? index : -1;
  }

  private currentLine(): ListRow | undefined {
    const rows = this.rows();
    return rows[this.syncListSelection(rows)];
  }

  private selectListRow(rows: readonly ListRow[], index: number): void {
    const row = rows[index];
    if (!row) return;
    this.selectedId = row.id;
    this.listIndex = index;
  }

  private get selection(): Selection {
    return { column: this.selectedColumn, id: this.selectedId, row: this.selectedRow };
  }

  private set selection(sel: Selection) {
    this.selectedColumn = sel.column;
    this.selectedId = sel.id;
    this.selectedRow = sel.row;
  }

  /** Keep the selection on a card while runs move, finish, or leave the board (see selection.ts) */
  private syncSelection(): void {
    this.selection = syncSelection(this.grouped(), this.selection);
  }

  private moveColumn(dir: -1 | 1): void {
    const cards = this.grouped();
    this.selection = moveColumn(cards, syncSelection(cards, this.selection), dir);
  }

  private moveRow(dir: -1 | 1): void {
    const cards = this.grouped();
    this.selection = moveRow(cards, syncSelection(cards, this.selection), dir);
  }

  /** Run of the selection; undefined in the backlog, where the selection is a ticket; in the list: the line's run */
  private selectedRunId(): string | undefined {
    if (this.layout === "list") return rowRun(this.currentLine())?.id;
    return BOARD_COLUMNS[this.selectedColumn]?.id === "backlog" ? undefined : this.selectedId;
  }

  private openTicket(ticket: Ticket | undefined): void {
    if (!ticket) return;
    this.view = { kind: "ticket", ticketId: ticket.id, scroll: 0 };
  }

  // ---------------------------------------------------------------- Actions

  /**
   * n: a new backlog ticket. Feature: the selected ticket's, else the most recently changed ticket
   * folder, else "backlog". ctrl+s in the dialog also starts it right away.
   */
  private openNewTicket(): void {
    const features = ticketFeatures(this.manager.repo);
    const feature = this.selectedFeature() ?? features[0] ?? DEFAULT_FEATURE;
    const dialog: NewTicketDialog = new NewTicketDialog(
      features,
      feature,
      (req) => {
        void (async () => {
          try {
            const created = await createTicket(
              this.manager.repo,
              { feature: req.feature, title: req.title, what: req.what, criteria: splitList(req.criteria), blockedBy: parseBlockers(req.blockedBy) },
              { noGit: this.demo },
            );
            await this.backlog.refresh();
            this.dialog = undefined;
            this.view = { kind: "board" };
            this.selectedColumn = BOARD_COLUMNS.findIndex((col) => col.id === "backlog");
            this.selectedId = created.id;
            const ticket = this.backlog.get(created.id);
            if (!created.committed) {
              this.notify(`Ticket ${created.id} created, not committed: ${created.notCommittedReason}`, "error");
            } else if (req.start && ticket) {
              this.startTicket(ticket);
            } else {
              this.notify(`Ticket ${created.id} created and committed: ${created.path}`);
            }
          } catch (err) {
            dialog.setError((err as Error).message);
          }
          this.tui.requestRender();
        })();
      },
      () => {
        this.dialog = undefined;
      },
    );
    this.dialog = dialog;
  }

  /** c: check the models again (after renewing a login, without restarting the board) */
  private async recheckModels(): Promise<void> {
    this.notify("Checking the models …");
    const result = await this.manager.checkAllModels();
    if (result.state === "failed") this.notify(`Model not reachable: ${result.failures.map((f) => `${f.model}: ${f.error}`).join("; ")}`, "error");
    else this.notify(`Models ok: ${result.state === "ok" ? result.models.join(", ") || "none" : ""}`);
  }

  /** s on a ticket: the new-run dialog with implement-ticket, the ticket's title and path filled in */
  private startTicket(ticket: Ticket | undefined): void {
    if (!ticket) return;
    const runs = this.manager.list();
    const held = heldTickets(this.passes());
    const refusal = ticketStartBlocker(ticket, runs, new Map([...held, ...plannedTickets(this.passes(), this.backlog.all(), runs, held)]));
    if (refusal) {
      this.notify(refusal, "error");
      return;
    }
    this.openNewRun({ workflow: TICKET_WORKFLOW, inputs: { task: `${ticket.number}: ${ticket.title}`, ticket: ticket.path } });
  }

  private openNewRun(prefill?: { workflow?: string; inputs?: Record<string, string> }): void {
    const workflows = this.manager.listWorkflows();
    const dialog: NewRunDialog = new NewRunDialog(
      workflows,
      (req) => {
        void (async () => {
          try {
            const state = await this.manager.createRun(req.workflowPath, req.title, req.inputs);
            this.dialog = undefined;
            this.selectedId = state.id;
            this.selectedColumn = BOARD_COLUMNS.findIndex((col) => col.id === "working");
            this.notify(`Run ${state.id} started: ${state.title}`);
          } catch (err) {
            dialog.setError((err as Error).message);
          }
          this.tui.requestRender();
        })();
      },
      () => {
        this.dialog = undefined;
      },
      prefill,
    );
    this.dialog = dialog;
  }

  private openAnswer(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (!run.pending) {
      this.notify("This run is not waiting for an answer");
      return;
    }
    const question = run.pending;
    this.dialog = new QuestionDialog(
      run,
      question,
      (answer) => {
        this.dialog = undefined;
        void Promise.resolve(this.manager.answer(run.id, answer)).then(
          (ok) => {
            if (!ok) this.notify("The question is no longer open", "error");
            this.tui.requestRender();
          },
          (err: Error) => this.notify(err.message, "error"),
        );
        this.tui.requestRender();
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private openWatch(runId: string | undefined): void {
    if (!runId || !this.manager.get(runId)) return;
    this.view = { kind: "watch", runId, scrollBack: 0, mode: "steer" };
    this.steerInput.setValue("");
  }

  private openDetail(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    this.view = { kind: "detail", runId: run.id, stageIndex: Math.max(0, run.history.length - 1), scroll: 0, follow: true };
  }

  /** ⏎ on a merged or done ticket: the path its run took, from the saved run */
  private openPast(runId: string, ticketId: string): void {
    const run = this.saved?.read(runId);
    if (!run) {
      this.notify(`The saved run ${runId} can no longer be read (.board/runs/${runId}.json)`, "error");
      return;
    }
    this.view = { kind: "detail", runId, stageIndex: Math.max(0, run.history.length - 1), scroll: 0, follow: false, past: { run, ticketId } };
  }

  /** D on a saved run: its branch is gone, so from its merge commit */
  private async openPastDiff(view: Extract<View, { kind: "detail" }>, run: RunState): Promise<void> {
    await this.attempt(async () => {
      const text = await mergedRunDiff(this.manager.repo, run.id);
      if (text === undefined) {
        const pr = prUrlOf(run);
        throw new Error(`The merge commit of run ${run.id} is not in this repo${pr ? `: it was delivered as ${pr}` : " (any more)"}`);
      }
      // left meanwhile: do not pull the person back
      if (this.view === view) this.view = { kind: "diff", runId: run.id, lines: sanitize(text || "(no changes)").split("\n"), scroll: 0, back: view };
    });
  }

  /** The ticket a run works on or did, if its file is there */
  private ticketOf(run: RunState): Ticket | undefined {
    return run.inputs.ticket ? this.backlog.all().find((t) => t.path === run.inputs.ticket) : undefined;
  }

  private async openDiff(runId: string | undefined): Promise<void> {
    if (!runId) return;
    await this.attempt(async () => {
      const text = await this.manager.diff(runId);
      const lines = sanitize(text || "(no changes)").split("\n");
      this.view = { kind: "diff", runId, lines, scroll: 0 };
    });
  }

  private confirmMerge(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    this.unlessBlocked(this.manager.mergeBlocker(run.id), () => this.checkBaseThenMerge(run.id));
  }

  private checkBaseThenMerge(runId: string): void {
    // the base moved since the run started: bring it up to date first, its checks and review
    // did not see what landed meanwhile (with conflicts, m could not merge it at all)
    void this.manager.needsUpdate(runId).then(
      (stale) => {
        if (stale) this.offerUpdate(runId, stale, true);
        else this.askMerge(runId);
        this.tui.requestRender();
      },
      () => {
        this.askMerge(runId);
        this.tui.requestRender();
      },
    );
  }

  /** u, or m on a stale run: confirm bringing the run up to date with its base */
  private offerUpdate(runId: string | undefined, stale?: { behind: number; conflicts: string[] }, fromMerge = false): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    this.unlessBlocked(this.manager.updateBlocker(run.id), () => this.askUpdate(run.id, stale, fromMerge));
  }

  private askUpdate(runId: string, stale: { behind: number; conflicts: string[] } | undefined, fromMerge: boolean): void {
    const run = this.manager.get(runId)?.state;
    if (!run) return;
    const status = stale ?? run.baseStatus;
    const behind = status ? `${run.baseBranch} has ${status.behind} new commit(s) since this run started. ` : "";
    const conflicts = status?.conflicts.length ? `They conflict with it in: ${status.conflicts.join(", ")}; an agent resolves that. ` : "";
    const why = fromMerge ? "Before merging, bring the run up to date: " : "";
    this.dialog = new ConfirmDialog(
      "Update with base",
      `${why}${behind}${conflicts}Merge ${run.baseBranch} into ${run.branch}, then run checks and review again? The run goes back to Verify; merge it with m afterwards.`,
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(() => this.manager.update(run.id), `Run ${run.id}: updating with ${run.baseBranch}`);
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private askMerge(runId: string): void {
    const run = this.manager.get(runId)?.state;
    if (!run) return;
    const target = this.manager.mergeTarget(run.id)!;
    const note = run.versions?.length
      ? ` The last published version ${target.label} is merged; later, unpublished changes are not.`
      : "";
    this.dialog = new ConfirmDialog(
      "Merge",
      `Merge ${target.label} into ${run.baseBranch} with --no-ff and remove the worktree ${run.worktree}?${note}`,
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(() => this.manager.merge(run.id), `${target.label} merged into ${run.baseBranch}`);
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private confirmDeliver(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    this.unlessBlocked(this.manager.deliverBlocker(run.id), () => this.askDeliver(run.id));
  }

  private askDeliver(runId: string): void {
    const run = this.manager.get(runId)?.state;
    if (!run) return;
    this.dialog = new ConfirmDialog(
      "Pull request",
      `Push ${run.branch} to origin and open a pull/merge request against ${run.baseBranch}? ` +
        "agent-fab then waits for CI; if it is red, an agent fixes it and pushes again. Needs gh or glab, logged in.",
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(async () => this.manager.deliver(run.id), `Run ${run.id}: delivering as PR/MR`);
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  private confirmDiscard(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (run.status === "running" || run.status === "waiting") {
      this.notify("Cancel active runs with x first", "error");
      return;
    }
    // delivered and merged on the forge: d finishes the run instead of discarding it
    const delivered = deliveredTicket(run, this.backlog.all());
    if (delivered) {
      this.dialog = new ConfirmDialog(
        "Done",
        `Run ${run.id} is delivered: ticket ${delivered.number} is ${delivered.status} in ${run.baseBranch}. Remove worktree ${run.worktree} and the local branch ${run.branch}? The pull/merge request and the pushed branch stay as they are.`,
        () => {
          this.dialog = undefined;
          if (this.view.kind !== "board") this.view = { kind: "board" };
          void this.attempt(() => this.manager.discard(run.id, "delivered"), `Run ${run.id} done`);
        },
        () => {
          this.dialog = undefined;
        },
      );
      return;
    }
    this.dialog = new ConfirmDialog(
      "Discard",
      `Discard run ${run.id}? Worktree ${run.worktree} and branch ${run.branch} will be deleted. This cannot be undone.`,
      () => {
        this.dialog = undefined;
        if (this.view.kind !== "board") this.view = { kind: "board" };
        void this.attempt(() => this.manager.discard(run.id), `Run ${run.id} discarded`);
      },
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  private confirmAbort(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run || (run.status !== "running" && run.status !== "waiting")) return;
    this.dialog = new ConfirmDialog(
      "Cancel",
      `Cancel run ${run.id} (${run.title})? pi is stopped, the worktree is kept.`,
      () => {
        this.dialog = undefined;
        void this.attempt(() => this.manager.cancel(run.id), `Run ${run.id} cancelled`);
      },
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  private resumeRun(runId: string | undefined): void {
    if (!runId) return;
    const run = this.manager.get(runId)?.state;
    if (!run) return;
    this.unlessBlocked(this.manager.resumeBlocker(runId), () => {
      void this.attempt(async () => this.manager.resume(runId), `Run ${runId} resumed at ${run.currentNode}`);
    });
  }

  /** Soft stop: finish the current version first */
  private finishAfterVersion(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    if (run.stopRequested) {
      this.notify("Stop already requested");
      return;
    }
    void Promise.resolve(this.manager.requestStop(run.id)).then(
      (ok) => {
        if (ok) this.notify(`Run ${run.id}: stop requested after the current version (cancel immediately: x)`);
        else this.notify("The run is not running", "error");
        this.tui.requestRender();
      },
      (err: Error) => this.notify(err.message, "error"),
    );
  }

  private editBudget(runId: string | undefined): void {
    const run = runId ? this.manager.get(runId)?.state : undefined;
    if (!run) return;
    const current = run.budgetMs !== undefined ? `${Math.round(run.budgetMs / 60_000)}m` : "no budget";
    this.dialog = new InputDialog(
      "Time budget",
      `Current: ${current}. New total budget (e.g. 45m, 2h) or change (+15m, -5m):`,
      run.budgetMs !== undefined ? "+15m" : "30m",
      (value) => {
        try {
          nextBudget(run.budgetMs, value);
        } catch (err) {
          return (err as Error).message;
        }
        this.dialog = undefined;
        void (async () => {
          try {
            const ms = await this.manager.setBudget(run.id, value);
            this.notify(`Run ${run.id}: budget ${Math.round(ms / 60_000)} min`);
          } catch (err) {
            this.notify((err as Error).message, "error");
          }
          this.tui.requestRender();
        })();
        return undefined;
      },
      () => {
        this.dialog = undefined;
      },
    );
  }

  /** On start: offer to resume interrupted runs */
  offerResume(): void {
    void Promise.resolve(this.manager.resumable()).then(
      (runs) => this.askResume(runs),
      () => {},
    );
  }

  private askResume(runs: RunState[]): void {
    if (runs.length === 0 || this.dialog) return;
    const list = runs.map((r) => `• ${r.id} ${r.title.slice(0, 50)} (at ${r.currentNode})`).join("\n");
    this.dialog = new ConfirmDialog(
      "Interrupted runs",
      `${runs.length} run(s) were interrupted when agent-fab last quit:\n${list}\n\nResume now? You can resume them individually later with r on the card.`,
      () => {
        this.dialog = undefined;
        for (const r of runs) {
          Promise.resolve()
            .then(() => this.manager.resume(r.id))
            .catch((err: Error) => this.notify(`${r.id}: ${err.message}`, "error"))
            .finally(() => this.tui.requestRender());
        }
        this.tui.requestRender();
      },
      () => {
        this.dialog = undefined;
        this.tui.requestRender();
      },
    );
    this.tui.requestRender();
  }

  /** Run next unless the check names a reason not to (shown as an error) */
  private unlessBlocked(check: MaybePromise<string | undefined>, next: () => void): void {
    void Promise.resolve(check).then(
      (blocker) => {
        if (blocker) this.notify(blocker, "error");
        else next();
        this.tui.requestRender();
      },
      (err: Error) => {
        this.notify(err.message, "error");
        this.tui.requestRender();
      },
    );
  }

  private confirmQuit(): void {
    // the daemon keeps the runs going
    if (this.onStop) {
      this.onQuit();
      return;
    }
    const active = this.manager.list().filter((r) => r.status === "running" || r.status === "waiting").length;
    if (active === 0) {
      this.onQuit();
      return;
    }
    this.dialog = new ConfirmDialog(
      "Quit",
      `${active} run(s) are still active. Quitting cancels them and saves them as interrupted. Worktrees are kept.`,
      () => this.onQuit(),
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  /** Q: stop the daemon; it cancels active runs and saves them as interrupted */
  private confirmStop(stop: () => void): void {
    const active = this.manager.list().filter((r) => r.status === "running" || r.status === "waiting").length;
    if (active === 0) {
      stop();
      return;
    }
    this.dialog = new ConfirmDialog(
      "Stop the daemon",
      `${active} run(s) are still active. Stopping the daemon cancels them and saves them as interrupted; resume them with r. Worktrees are kept. (q only disconnects, and they keep running.)`,
      () => {
        this.dialog = undefined;
        stop();
      },
      () => {
        this.dialog = undefined;
      },
      true,
    );
  }

  // ---------------------------------------------------------------- Input

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.confirmQuit();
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
        this.handleBoardInput(data);
        break;
      case "detail":
        this.handleDetailInput(data, this.view);
        break;
      case "watch":
        this.handleWatchInput(data, this.view);
        break;
      case "diff":
        this.handleDiffInput(data, this.view);
        break;
      case "ticket":
        this.handleTicketInput(data, this.view);
        break;
      case "autopilot":
        this.handleAutopilotInput(data, this.view);
        break;
    }
    this.tui.requestRender();
  }

  private handleCommonRunKeys(data: string, runId: string | undefined): boolean {
    switch (data) {
      case "w":
        this.openWatch(runId);
        return true;
      case "s":
        this.openWatch(runId);
        return true;
      case "a":
        this.openAnswer(runId);
        return true;
      case "m":
        this.confirmMerge(runId);
        return true;
      case "p":
        this.confirmDeliver(runId);
        return true;
      case "d":
        this.confirmDiscard(runId);
        return true;
      case "x":
        this.confirmAbort(runId);
        return true;
      case "r":
        this.resumeRun(runId);
        return true;
      case "f":
        this.finishAfterVersion(runId);
        return true;
      case "b":
        this.editBudget(runId);
        return true;
      case "D":
        void this.openDiff(runId);
        return true;
      case "u":
        this.offerUpdate(runId);
        return true;
    }
    return false;
  }

  private handleBoardInput(data: string): void {
    if (this.filterActive) {
      this.handleFilterInput(data);
      return;
    }
    if (data === "v") {
      this.switchLayout();
      return;
    }
    if (this.layout === "list") {
      this.handleListInput(data);
      return;
    }
    if (this.handleGlobalKey(data)) return;
    if (matchesKey(data, "left") || data === "h") this.moveColumn(-1);
    else if (matchesKey(data, "right") || data === "l") this.moveColumn(1);
    else if (matchesKey(data, "up") || data === "k") this.moveRow(-1);
    else if (matchesKey(data, "down") || data === "j") this.moveRow(1);
    else if (matchesKey(data, "enter")) {
      const ticket = this.selectedTicket();
      if (ticket) this.openTicket(ticket);
      else this.openDetail(this.selectedRunId());
    } else if (data === "s" && this.selectedTicket()) this.startTicket(this.selectedTicket());
    else this.handleCommonRunKeys(data, this.selectedRunId());
  }

  /** v: the list or the kanban board; the selected ticket or run stays selected where it can */
  private switchLayout(): void {
    this.layout = this.layout === "list" ? "board" : "list";
    if (this.layout === "board") this.syncSelection();
  }

  /** Keys that work the same in the list and on the board; true if handled */
  private handleGlobalKey(data: string): boolean {
    if (data === "n") this.openNewTicket();
    else if (data === "N") this.openNewRun();
    else if (data === "t") this.allDone = !this.allDone;
    else if (data === "c") void this.recheckModels();
    else if (data === "A") this.openAutopilot();
    else if (data === "/") this.filterActive = true;
    else if (matchesKey(data, "escape")) this.filter = "";
    else if (data === "q") this.confirmQuit();
    else if (data === "Q" && this.onStop) this.confirmStop(this.onStop);
    else return false;
    if (this.layout === "board") this.syncSelection();
    return true;
  }

  private handleListInput(data: string): void {
    const rows = this.rows();
    const index = this.syncListSelection(rows);
    const row = rows[index];
    if (matchesKey(data, "up") || data === "k") this.selectListRow(rows, stepRow(rows, index, -1));
    else if (matchesKey(data, "down") || data === "j") this.selectListRow(rows, stepRow(rows, index, 1));
    else if (matchesKey(data, "tab")) this.selectListRow(rows, nextWanting(rows, index));
    else if (data === " " && row?.kind === "ticket") this.toggleCheck(row);
    else if (data === " " && rowFeature(row)) this.toggleFold(rowFeature(row)!, rows);
    // checked tickets: s (or A without an open pass) starts the autopilot over them, esc clears them
    else if (this.checks.size > 0 && data === "s") this.startAutopilot();
    else if (this.checks.size > 0 && matchesKey(data, "escape")) this.checks.clear();
    else if (row?.kind === "feature" && this.handleFeatureKey(data, row)) return;
    else if (row?.kind === "done" && matchesKey(data, "enter")) this.allDone = !this.allDone;
    else if (row?.kind === "ticket" && !row.run && row.past && matchesKey(data, "enter")) this.openPast(row.past, row.ticket.id);
    else if (row?.kind === "ticket" && !row.run && matchesKey(data, "enter")) this.openTicket(row.ticket);
    else if (row?.kind === "ticket" && data === "i") this.openTicket(row.ticket);
    else if (row?.kind === "ticket" && !row.run && data === "s") this.startTicket(row.ticket);
    else if (matchesKey(data, "enter")) this.openDetail(rowRun(row)?.id);
    else if (this.handleGlobalKey(data)) return;
    else this.handleCommonRunKeys(data, rowRun(row)?.id);
  }

  /** space: fold or unfold a feature; folding moves the selection to its head line */
  private toggleFold(feature: string, rows: readonly ListRow[]): void {
    const head = rows.find((r) => r.kind === "feature" && r.feature === feature);
    const folded = head?.kind === "feature" ? head.folded : false;
    this.folds.set(feature, !folded);
    if (!folded) this.selectedId = featureId(feature);
  }

  /** Keys on a feature's head line: its autopilot pass, or a new one over the feature; true if handled */
  private handleFeatureKey(data: string, row: Extract<ListRow, { kind: "feature" }>): boolean {
    const pass = row.pass;
    if (matchesKey(data, "enter")) {
      if (pass) {
        const at = this.passes().findIndex((p) => p.id === pass.id);
        this.view = { kind: "autopilot", selected: Math.max(0, at), scroll: 0 };
      } else this.toggleFold(row.feature, this.rows());
      return true;
    }
    if (data === "s") {
      this.startAutopilot(row.feature);
      return true;
    }
    if (!pass) return false;
    const run = pass.current ? this.manager.get(pass.current)?.state : undefined;
    return this.passKey(data, pass, run);
  }

  /** Typing the search (/): esc clears it, enter keeps it */
  private handleFilterInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.filterActive = false;
      this.filter = "";
    } else if (matchesKey(data, "enter")) {
      this.filterActive = false;
    } else if (matchesKey(data, "backspace")) {
      this.filter = this.filter.slice(0, -1);
    } else if (data.length === 1 && data >= " ") {
      this.filter += data;
    }
    if (this.layout === "board") this.syncSelection();
  }

  // ---------------------------------------------------------------- Autopilot

  private passes(): AutoPass[] {
    return this.manager.autopilot?.passes() ?? [];
  }

  /** "autopilot <pass> · merged" for a ticket an open pass merged, for the ticket view */
  private heldLabel(ticketId: string): string | undefined {
    const pass = heldByPass(this.passes()).get(ticketId);
    return pass ? `autopilot ${pass} · merged, not taken over (A)` : undefined;
  }

  /** A: the overview while a pass is open (or was), else start one */
  private openAutopilot(): void {
    if (!this.manager.autopilot) {
      this.notify("The autopilot runs in the repo's daemon; this board has none (demo or --no-daemon)", "error");
      return;
    }
    if (this.passes().some((p) => !p.closed)) this.view = { kind: "autopilot", selected: 0, scroll: 0 };
    else this.startAutopilot();
  }

  /** The feature a new pass goes over: the selected one's, else the only one with ready tickets */
  private autopilotFeature(): string | undefined {
    const selected = this.selectedFeature();
    if (selected) return selected;
    const held = heldTickets(this.passes());
    const ready = [...new Set(this.backlog.all().filter((t) => t.state === "ready" && !t.uncommitted && !held.has(t.id)).map((t) => t.feature))];
    if (ready.length === 1) return ready[0];
    this.notify(
      ready.length === 0 ? "No ready ticket in the backlog for the autopilot" : `Ready tickets in ${ready.join(", ")}: select a ticket of the feature in the backlog, then A`,
      "error",
    );
    return undefined;
  }

  /**
   * Show the plan of a pass over the feature (default: the selection's), start it on yes. With
   * tickets checked in the list, over just those, which must be in one feature.
   */
  private startAutopilot(over?: string): void {
    const autopilot = this.manager.autopilot;
    if (!autopilot) {
      this.notify("The autopilot runs in the repo's daemon; this board has none (demo or --no-daemon)", "error");
      return;
    }
    this.pruneChecks();
    const checked = this.layout === "list" ? [...this.checks] : [];
    const features = [...new Set(checked.map((id) => id.slice(0, id.lastIndexOf("/"))))];
    if (features.length > 1) {
      this.notify(`Checked tickets in ${features.join(", ")}: a pass goes over one feature; uncheck the others (esc clears all)`, "error");
      return;
    }
    const feature = features[0] ?? over ?? this.autopilotFeature();
    if (!feature) return;
    const options: AutoStartOptions = checked.length > 0 ? { tickets: checked } : {};
    void this.attempt(async () => {
      const plan = await autopilot.preview(feature, options);
      if (plan.order.length === 0) {
        const why = plan.skipped.map((s) => `${s.number} ${s.reason}`).join("; ");
        this.notify(`Nothing for the autopilot in ${feature}: no ready ticket${why ? ` (${why})` : ""}`, "error");
        return;
      }
      this.dialog = new ConfirmDialog(
        "Start autopilot",
        describePlan(plan).join("\n"),
        () => {
          this.dialog = undefined;
          void this.attempt(async () => {
            const pass = await autopilot.start(feature, options);
            for (const id of checked) this.checks.delete(id);
            // the list shows the pass on its feature's head line; the board has the overview
            if (this.layout === "list") this.selectedId = featureId(feature);
            else this.view = { kind: "autopilot", selected: 0, scroll: 0 };
            this.notify(`Autopilot pass ${pass.id} over ${feature} started on ${pass.branch}`);
          });
        },
        () => {
          this.dialog = undefined;
        },
      );
      this.tui.requestRender();
    });
  }

  private handleAutopilotInput(data: string, view: Extract<View, { kind: "autopilot" }>): void {
    if (matchesKey(data, "escape") || data === "q" || data === "A") {
      this.view = { kind: "board" };
      return;
    }
    const passes = this.passes();
    const pass = passes[view.selected];
    const run = pass?.current && !pass.closed ? this.manager.get(pass.current)?.state : undefined;
    const page = Math.max(1, this.terminal.rows - 4);
    const step = scrollKey(data);
    if (matchesKey(data, "left") || data === "h") view.selected = Math.max(0, view.selected - 1);
    else if (matchesKey(data, "right") || data === "l") view.selected = Math.min(passes.length - 1, view.selected + 1);
    else if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
    else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
    else if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, page));
    else if (matchesKey(data, "enter") && run) this.openDetail(run.id);
    // offered only without an open pass; otherwise the daemon says which one is open and what to do
    else if (data === "s") this.startAutopilot();
    else if (pass) this.passKey(data, pass, run);
  }

  /** x, r, m, p, d on a pass (overview, or its feature's line in the list); true if the key is one of them */
  private passKey(data: string, pass: AutoPass, run: RunState | undefined): boolean {
    const can = passKeys(pass, run !== undefined);
    if (data === "x" && can.stop) this.confirmPass(pass, "stop");
    else if (data === "r" && can.resume) this.confirmPass(pass, "resume");
    // merged nothing: there is nothing to merge or deliver (the footer offers only d)
    else if ((data === "m" || data === "p") && (can.takeOver || can.runFirst) && emptyPass(pass)) {
      this.notify(`Pass ${pass.id} merged no ticket: nothing to take over; d discards it, s starts a new one`, "error");
    } else if (data === "m" && can.takeOver) this.confirmPass(pass, "merge");
    else if (data === "p" && can.takeOver) this.confirmPass(pass, "deliver");
    // its run is still there: d discards both, after saying so
    else if (data === "d" && (can.takeOver || can.runFirst)) this.confirmPass(pass, "discard", run);
    else if ((data === "m" || data === "p") && can.runFirst && run) {
      this.notify(`Run ${run.id} of the pass is still there (${run.status}): merge or discard it first (⏎ opens it); then m or p here`, "error");
    } else return ["x", "r", "m", "p", "d"].includes(data);
    return true;
  }

  /** Confirm and do a pass action; discard with `run` (the pass's run, still there) discards that run first */
  private confirmPass(pass: AutoPass, action: AutoAction, run?: RunState): void {
    const autopilot = this.manager.autopilot;
    if (!autopilot) return;
    if (run && (run.status === "running" || run.status === "waiting")) {
      this.notify(`Run ${run.id} of the pass is still active: cancel it with x first`, "error");
      return;
    }
    const merged = pass.tickets.filter((t) => t.result === "merged").length;
    const alsoRun = action === "discard" && run ? `Run ${run.id} (${run.title}, ${run.status}) goes too: its worktree ${run.worktree} and branch ${run.branch} are deleted. ` : "";
    const what: Record<typeof action, [string, string, string]> = {
      stop: ["Stop autopilot", `Stop pass ${pass.id} over ${pass.feature}? Its active run is cancelled and stays on the board; r resumes the pass later.`, "stopped"],
      resume: ["Resume autopilot", `Resume pass ${pass.id} over ${pass.feature}${pass.reason ? ` (${pass.reason})` : ""}?`, "resumed"],
      merge: [
        "Merge autopilot branch",
        `Merge ${pass.branch} (${merged} ticket(s)) into ${pass.from} (--no-ff) and delete it?`,
        `merged into ${pass.from}`,
      ],
      deliver: [
        "Deliver as PR",
        `Push ${pass.branch} (${merged} ticket(s)) and open a pull/merge request into ${pass.from}, listing its tickets? The local branch is deleted then; merge the request on the forge.`,
        "delivered",
      ],
      discard: ["Discard autopilot branch", `${alsoRun}Delete ${pass.branch} with its ${merged} merged ticket(s), without merging? The tickets stay open.`, "discarded"],
    };
    const [title, message, done] = what[action];
    this.dialog = new ConfirmDialog(
      title,
      message,
      () => {
        this.dialog = undefined;
        if (action === "deliver") this.notify(`Pass ${pass.id}: pushing ${pass.branch} and opening the request …`);
        void this.attempt(async () => {
          if (alsoRun && run) await this.manager.discard(run.id);
          const after = await autopilot.act(action, pass.id);
          // taken over: its tickets are no longer held; read them now (resolved after a merge,
          // open again after a discard) instead of showing them as open for up to two seconds
          if (action !== "stop" && action !== "resume") await this.backlog.refresh().catch(() => undefined);
          this.notify(`Pass ${pass.id} ${done}${after.prUrl && action === "deliver" ? ` as ${after.prUrl}` : ""}`);
        });
      },
      () => {
        this.dialog = undefined;
      },
      action === "discard",
    );
  }

  private handleTicketInput(data: string, view: Extract<View, { kind: "ticket" }>): void {
    if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
      this.view = view.back ?? { kind: "board" };
      if (!view.back) this.selectedId = view.ticketId;
      return;
    }
    if (data === "s") {
      this.startTicket(this.backlog.get(view.ticketId));
      return;
    }
    const page = Math.max(1, this.terminal.rows - 4);
    const step = scrollKey(data);
    if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
    else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
    else if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, page));
    else if (data === " ") view.scroll += page;
    else if (data === "b") view.scroll = Math.max(0, view.scroll - page);
    else if (matchesKey(data, "home") || data === "g") view.scroll = 0;
    else if (matchesKey(data, "end") || data === "G") view.scroll = Number.MAX_SAFE_INTEGER;
  }

  private handleDetailInput(data: string, view: Extract<View, { kind: "detail" }>): void {
    const run = view.past?.run ?? this.manager.get(view.runId)?.state;
    if (!run) {
      this.view = { kind: "board" };
      return;
    }
    if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
      this.view = { kind: "board" };
      this.selectedId = view.past?.ticketId ?? view.runId;
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      view.stageIndex = Math.max(0, view.stageIndex - 1);
      view.scroll = 0;
      view.follow = false;
    } else if (matchesKey(data, "down") || data === "j") {
      view.stageIndex = Math.min(run.history.length - 1, view.stageIndex + 1);
      view.scroll = 0;
      view.follow = !view.past && view.stageIndex === run.history.length - 1;
    } else if (data === "i") {
      const ticket = this.ticketOf(run);
      if (ticket) this.view = { kind: "ticket", ticketId: ticket.id, scroll: 0, back: view };
    } else {
      const step = scrollKey(data);
      // the stage box is the window minus header, footer and its border
      if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, this.terminal.rows - 6));
      else if (!view.past) this.handleCommonRunKeys(data, view.runId);
      else if (data === "D") void this.openPastDiff(view, run);
    }
  }

  private handleWatchInput(data: string, view: Extract<View, { kind: "watch" }>): void {
    if (matchesKey(data, "escape")) {
      this.view = { kind: "board" };
      this.selectedId = view.runId;
      return;
    }
    if (matchesKey(data, "ctrl+x")) {
      this.confirmAbort(view.runId);
      return;
    }
    if (matchesKey(data, "tab")) {
      view.mode = view.mode === "steer" ? "followUp" : "steer";
      return;
    }
    // the steer field has the focus: ctrl+u/ctrl+d edit it
    const step = scrollKey(data, { ctrl: false });
    if (matchesKey(data, "up")) view.scrollBack += 1;
    else if (matchesKey(data, "down")) view.scrollBack = Math.max(0, view.scrollBack - 1);
    else if (step) view.scrollBack = Math.max(0, view.scrollBack - scrollLines(step, 15));
    else if (matchesKey(data, "end")) view.scrollBack = 0;
    else if (matchesKey(data, "enter")) {
      const text = this.steerInput.getValue().trim();
      if (!text) return;
      if (!this.manager.canSteer(view.runId)) {
        this.notify("No agent stage is running that can be steered", "error");
        return;
      }
      this.steerInput.setValue("");
      const label = view.mode === "steer" ? "Steer" : "Follow-up";
      void this.attempt(() => this.manager.steer(view.runId, text, view.mode), `${label} sent`);
    } else {
      this.steerInput.handleInput(data);
    }
  }

  private handleDiffInput(data: string, view: Extract<View, { kind: "diff" }>): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.view = view.back ?? { kind: "board" };
      if (!view.back) this.selectedId = view.runId;
      return;
    }
    const page = Math.max(1, this.terminal.rows - 4);
    const step = scrollKey(data);
    if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
    else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
    else if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, page));
    else if (data === " ") view.scroll += page;
    else if (data === "b") view.scroll = Math.max(0, view.scroll - page);
    else if (matchesKey(data, "home") || data === "g") view.scroll = 0;
    else if (matchesKey(data, "end") || data === "G") view.scroll = view.lines.length;
  }

  // ---------------------------------------------------------------- Rendering

  /** The run whose log the watch view keeps up to date (Board.watch), and how to stop that */
  private watching: { runId: string; stop: () => void } | undefined;

  private syncWatch(): void {
    const runId = this.view.kind === "watch" ? this.view.runId : undefined;
    if (this.watching?.runId === runId) return;
    this.watching?.stop();
    this.watching = runId ? { runId, stop: this.manager.watch(runId) } : undefined;
  }

  render(width: number): string[] {
    const height = Math.max(10, this.terminal.rows);
    const now = Date.now();
    this.syncWatch();
    this.status.update(this.manager.list());
    let lines: string[];
    switch (this.view.kind) {
      case "board": {
        // tickets are files: read them again every few seconds, redraw when they changed
        this.backlog.refreshIfStale(() => this.tui.requestRender());
        if (this.layout === "list") {
          lines = this.renderListView(width, height, now);
          break;
        }
        this.syncSelection();
        const model: BoardModel = {
          runs: this.manager.list(),
          tickets: this.backlogColumn(),
          allTickets: this.backlog.all(),
          allDone: this.allDone,
          selectedColumn: this.selectedColumn,
          filter: this.filter,
          filterActive: this.filterActive,
          repoLabel: this.demo ? "simulated runs, no pi, no tokens" : this.manager.repo.replace(homedir(), "~"),
          now,
          demo: this.demo,
          ...(this.onStop ? { daemon: true } : {}),
          models: this.manager.models,
          autopilot: autopilotBadge(this.passes()),
          pass: openPass(this.passes()),
          held: heldByPass(this.passes()),
          ...(this.manager.autopilot ? { hasAutopilot: true } : {}),
          ...(this.selectedId ? { selectedId: this.selectedId } : {}),
        };
        lines = renderBoard(model, width, height);
        break;
      }
      case "detail": {
        const past = this.view.past?.run;
        const run = past ?? this.manager.get(this.view.runId)?.state;
        if (!run) {
          this.view = { kind: "board" };
          return this.render(width);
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
            ...(past ? { past: closedAs(past) === "delivered" ? `delivered as ${prUrlOf(past) ?? "a pull/merge request"}` : `merged into ${past.baseBranch}` } : {}),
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
          return this.render(width);
        }
        lines = renderWatch(
          {
            run: managed.state,
            log: managed.log,
            scrollBack: this.view.scrollBack,
            inputLine: this.steerInput.render(Math.max(1, width - 14))[0] ?? "",
            mode: this.view.mode,
            canSteer: this.manager.canSteer(this.view.runId),
            now,
          },
          width,
          height,
        );
        break;
      }
      case "diff":
        lines = this.renderDiff(this.view, width, height);
        break;
      case "ticket": {
        this.backlog.refreshIfStale(() => this.tui.requestRender());
        const ticket = this.backlog.get(this.view.ticketId);
        if (!ticket) {
          this.view = { kind: "board" };
          return this.render(width);
        }
        lines = renderTicket(ticket, this.backlog.all(), this.view, width, height, runForTicket(ticket, this.manager.list()), this.heldLabel(ticket.id));
        break;
      }
      case "autopilot":
        lines = renderAutopilot(this.passes(), this.view, width, height, (id) => this.manager.get(id) !== undefined);
        break;
    }

    // a message stands for a while in place of the keys; in the list in place of the ticker, so the keys stay
    const toast = this.toast(now);
    if (toast && !(this.view.kind === "board" && this.layout === "list")) lines[lines.length - 1] = fit(` ${toast}`, width);

    if (this.dialog) lines = overlay(lines, this.dialog.render(width, height), width);
    return lines.slice(0, height);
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
    const rows = this.rows();
    const selected = this.syncListSelection(rows);
    const onBoard = (id: string) => this.manager.get(id) !== undefined;
    return renderList(
      {
        runs: this.manager.list(),
        repoLabel: this.demo ? "simulated runs, no pi, no tokens" : this.manager.repo.replace(homedir(), "~"),
        demo: this.demo,
        models: this.manager.models,
        filter: this.filter,
        filterActive: this.filterActive,
        // the pass is on its feature's head line: no badge in the header
        rows,
        selected,
        now,
        keys: listKeys(rows[selected], { hasAutopilot: this.manager.autopilot !== undefined, daemon: this.onStop !== undefined, onBoard, checked: this.checks.size }),
        ticker: this.toast(now) ?? lastEvent(this.manager.list(), this.passes(), now),
        zebra: this.zebra,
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

  private renderDiff(view: Extract<View, { kind: "diff" }>, width: number, height: number): string[] {
    const run = view.back?.past?.run ?? this.manager.get(view.runId)?.state;
    const out: string[] = [];
    out.push(spread(` ${c.gray("←")} Diff ${c.cyan(run?.branch ?? "")} ${c.gray(`against ${run?.baseBranch ?? ""}`)}`, c.gray(`${view.lines.length} lines `), width));
    out.push(c.darkGray("─".repeat(width)));
    const body = height - 3;
    const wrapped = view.lines.flatMap((l) => (l === "" ? [""] : wrapText(l, width - 1)));
    view.scroll = Math.min(view.scroll, Math.max(0, wrapped.length - body));
    for (const line of wrapped.slice(view.scroll, view.scroll + body)) {
      const colored = line.startsWith("+") && !line.startsWith("+++")
        ? c.green(line)
        : line.startsWith("-") && !line.startsWith("---")
          ? c.red(line)
          : line.startsWith("@@")
            ? c.cyan(line)
            : line.startsWith("diff ") || line.startsWith("index ")
              ? c.bold(c.white(line))
              : line;
      out.push(fit(` ${colored}`, width));
    }
    while (out.length < height - 1) out.push("");
    out.push(fit(c.gray(` ↑↓ space/b ${SCROLL_HINT} scroll  g/G top/bottom  esc back`), width));
    return out.map((l) => fit(l, width));
  }
}
