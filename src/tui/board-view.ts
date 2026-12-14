// Board: the backlog (tickets) and the four run columns with cards, header line, footer line. The
// list (list-view.ts) is the main view; this kanban board stays behind v for now and gets no new
// features.

import { deliveredTicket, isDone, runForTicket, type Ticket } from "../board/backlog.ts";
import { BOARD_COLUMNS, type BoardColumn, COLUMNS, type Column, columnFor, sortRuns } from "../board/columns.ts";
import type { RunState } from "../engine/types.ts";
import type { ModelCheckState } from "../board/manager.ts";
import { COLUMN_COLOR, cardHints, diffText, elapsed, nodeBadge, statusLine } from "./cards.ts";
import type { AutoPass } from "../board/auto.ts";
import { PASS_CARD_HEIGHT, renderPassCard } from "./autopilot-view.ts";
import { box, c, fit, formatTotalCost, spread, wrapText } from "./draw.ts";

export const CARD_HEIGHT = 8;
/** Done tickets get a flat card: number and status, title (plus the frame) */
export const DONE_CARD_HEIGHT = 4;
const MIN_COLUMN_WIDTH = 30;

export interface BoardModel {
  runs: RunState[];
  /** The backlog column: open tickets in board order, then recently done ones (see backlog.ts) */
  tickets?: Ticket[];
  /** Every ticket, done ones included, to see which delivered runs are done; default: tickets */
  allTickets?: Ticket[];
  /** All done tickets are shown (t), not only the recent ones */
  allDone?: boolean;
  /** Run id, or ticket id in the backlog */
  selectedId?: string;
  /** Column of the selection (index in BOARD_COLUMNS); with no card selected the column to highlight */
  selectedColumn: number;
  filter: string;
  filterActive: boolean;
  repoLabel: string;
  now: number;
  demo: boolean;
  /** The runs live in the repo's daemon: q only disconnects, Q stops the daemon */
  daemon?: boolean;
  /** Result of the model check when the board started (see RunManager.checkAllModels) */
  models?: ModelCheckState;
  /** The open autopilot pass for the header (see autopilot-view.ts), "" when none */
  autopilot?: string;
  /** The board has an autopilot (a daemon's board): A in the keys */
  hasAutopilot?: boolean;
  /** Tickets merged in an open autopilot pass, and the pass (see heldByPass): below a line of their own */
  held?: ReadonlyMap<string, string>;
  /** The open autopilot pass (see openPass): a card on top of the backlog, kept there while it scrolls */
  pass?: AutoPass;
}

/** The model check in the header: quiet when ok, a note while checking, red on a failure */
function modelBadge(models: ModelCheckState | undefined): string {
  if (!models) return "";
  switch (models.state) {
    case "checking":
      return c.gray("  ◌ checking models …");
    case "failed":
      return c.red(`  ✗ ${models.failures.map((f) => `${f.model}: ${f.error}`).join("; ")}`) + c.gray("  c check again");
    default:
      return "";
  }
}

export type Grouped = Record<Column, RunState[]>;

/** Cards of every board column: tickets in the backlog, runs in the others */
export type BoardCards = { backlog: Ticket[] } & Grouped;

function matches(hay: string, filter: string): boolean {
  if (!filter) return true;
  const text = hay.toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((t) => text.includes(t));
}

export function matchesFilter(run: RunState, filter: string): boolean {
  return matches(`${run.title} ${run.repoName} ${run.workflowName} ${run.currentNode ?? ""} ${run.id}`, filter);
}

export function ticketMatchesFilter(ticket: Ticket, filter: string): boolean {
  return matches(`${ticket.title} ${ticket.feature} ${ticket.number} ${ticket.status} ${ticket.id}`, filter);
}

export function groupRuns(runs: RunState[], filter: string): Grouped {
  const grouped: Grouped = { working: [], pending: [], verify: [], merge: [] };
  for (const run of runs) if (matchesFilter(run, filter)) grouped[columnFor(run)].push(run);
  for (const col of COLUMNS) grouped[col.id] = sortRuns(grouped[col.id]);
  return grouped;
}

export function groupCards(runs: RunState[], tickets: readonly Ticket[], filter: string): BoardCards {
  return { backlog: tickets.filter((t) => ticketMatchesFilter(t, filter)), ...groupRuns(runs, filter) };
}

function renderCard(run: RunState, column: Column, width: number, selected: boolean, now: number, delivered?: Ticket): string[] {
  const inner = width - 2;
  const compact = inner < 26;
  const k = (key: string, rest: string) => (compact ? c.gray(key) : `${c.gray("[")}${c.white(key)}${c.gray("]")}${c.gray(rest)}`);
  const title = wrapText(run.title, inner);
  const lines = [
    spread(c.cyan(run.repoName) + c.darkGray(` #${run.id}`), c.gray(elapsed(run, now)), inner),
    c.bold(c.white(fit(title[0] ?? "", inner))),
    title.length > 1 ? c.bold(c.white(fit(title.length > 2 ? `${title[1]!.slice(0, -1)}…` : title[1]!, inner))) : "",
    nodeBadge(run, now),
    delivered ? deliveredLine(delivered) : statusLine(run, now),
    spread(diffText(run), delivered ? k("d", "one") : cardHints(run, column, compact), inner),
  ];
  return frame(lines, column, width, selected);
}

/** A delivered run whose ticket is done in the base branch: its request was merged */
export function deliveredLine(ticket: Ticket): string {
  return c.green(`✓ delivered · ${ticket.number} ${ticket.status}`);
}

/** What a ticket card says about the ticket's state, one line; with a run: the run */
/**
 * The ticket's state on its card: done, its run, merged in an autopilot pass not taken over yet
 * (`held`: the label, e.g. "autopilot 54ca27 · merged"), blocked, ready or waiting.
 */
export function ticketStatusLine(t: Ticket, run?: RunState, held?: string): string {
  if (isDone(t)) {
    const mark = t.status === "wontfix" ? c.gray(`✗ ${t.status}`) : c.green(`✓ ${t.status}`);
    return run ? mark + c.gray(` · run #${run.id}`) : mark;
  }
  if (run) {
    const done = run.status === "succeeded" ? "ready to merge" : run.status;
    return c.lightBlue(`▶ run #${run.id} · ${done}`);
  }
  if (held) return c.cyan(`◆ ${held}`);
  if (t.state === "blocked") return c.gray(`⛔ blocked by ${t.openBlockers.join(", ")}`);
  if (t.state === "ready") return c.green(`● ${t.status}`);
  return c.orange(`◌ ${t.status || "no status"}`);
}

/** Height of a card on the board: flat for done tickets, the full card for everything else */
export function cardHeight(item: RunState | Ticket, column: BoardColumn, held = false): number {
  return column === "backlog" && (held || isDone(item as Ticket)) ? DONE_CARD_HEIGHT : CARD_HEIGHT;
}

/**
 * Which cards of a column fit into `space` lines, as [start, end): from the top, scrolled down just
 * far enough that the selected card (index, -1 for none) is whole on screen. At least one card.
 */
export function cardWindow(heights: readonly number[], selIndex: number, space: number): [number, number] {
  const sum = (from: number, to: number) => heights.slice(from, to).reduce((a, h) => a + h, 0);
  let start = 0;
  if (selIndex >= 0) while (start < selIndex && sum(start, selIndex + 1) > space) start++;
  let end = start;
  while (end < heights.length && (end === start || sum(start, end + 1) <= space)) end++;
  return [start, end];
}

/** A done ticket's flat card: feature, number and status on one line, the title dimmed below */
function renderDoneTicketCard(t: Ticket, width: number, selected: boolean, run: RunState | undefined): string[] {
  const inner = width - 2;
  const lines = [spread(c.cyan(t.feature) + c.darkGray(` · ${t.number}`), ticketStatusLine(t, run), inner), c.gray(fit(t.title, inner))];
  return frame(lines, "backlog", width, selected, DONE_CARD_HEIGHT);
}

/** A ticket merged in an open autopilot pass: flat like a done one, below the pass's line */
function renderHeldTicketCard(t: Ticket, width: number, selected: boolean): string[] {
  const inner = width - 2;
  const lines = [spread(c.cyan(t.feature) + c.darkGray(` · ${t.number}`), c.cyan("◆ merged"), inner), c.gray(fit(t.title, inner))];
  return frame(lines, "backlog", width, selected, DONE_CARD_HEIGHT);
}

function renderTicketCard(t: Ticket, width: number, selected: boolean, run: RunState | undefined, held: string | undefined): string[] {
  const inner = width - 2;
  const done = isDone(t);
  if (done) return renderDoneTicketCard(t, width, selected, run);
  if (held) return renderHeldTicketCard(t, width, selected);
  const dim = done || (t.state === "blocked" && !run);
  const titleColor = dim ? c.gray : (s: string) => c.bold(c.white(s));
  const title = wrapText(t.title, inner);
  const criteria = t.criteria.total > 0 && !done ? c.gray(`☐ ${t.criteria.done}/${t.criteria.total}`) : "";
  const notes = [t.uncommitted ? c.orange("not committed") : "", t.warnings.length > 0 ? c.orange(`⚠ ${t.warnings[0]}`) : ""].filter(Boolean).join(c.darkGray(" · "));
  const lines = [
    spread(c.cyan(t.feature) + c.darkGray(` · ${t.number}`), criteria, inner),
    titleColor(fit(title[0] ?? "", inner)),
    title.length > 1 ? titleColor(fit(title.length > 2 ? `${title[1]!.slice(0, -1)}…` : title[1]!, inner)) : "",
    ticketStatusLine(t, run, held),
    notes,
    spread("", c.gray(t.state === "ready" && !run && !held && !t.uncommitted ? "[⏎] show [s]tart" : "[⏎] show"), inner),
  ];
  return frame(lines, "backlog", width, selected);
}

function frame(lines: string[], column: BoardColumn, width: number, selected: boolean, height = CARD_HEIGHT): string[] {
  const border = selected ? (s: string) => c.bold(COLUMN_COLOR[column](s)) : c.darkGray;
  const boxed = box(lines, width, { border }, height);
  if (selected) boxed[0] = boxed[0]!.replace("┌─", "┌▶");
  return boxed;
}

/** A line in the backlog: before the done tickets, or before those an autopilot pass merged */
function backlogLine(text: string, width: number, color: (s: string) => string = c.darkGray): string {
  const label = ` ${text} `;
  return color(fit(`──${label}${"─".repeat(Math.max(0, width - 2 - label.length))}`, width));
}

export function visibleColumnRange(width: number, selectedColumn: number, total = BOARD_COLUMNS.length): [number, number] {
  const count = Math.max(1, Math.min(total, Math.floor(width / MIN_COLUMN_WIDTH)));
  let start = Math.max(0, selectedColumn - Math.floor(count / 2));
  start = Math.min(start, total - count);
  return [start, start + count];
}

/** What the two header lines show, on the board and in the list (see list-view.ts) */
export type HeaderModel = Pick<BoardModel, "runs" | "repoLabel" | "demo" | "models" | "filter" | "filterActive" | "autopilot">;

/** The header: repo, model check, running and waiting runs, cost; then the search and the open pass */
/** The header's pieces: the repo (with DEMO and the model check), the run counts and cost, the search */
export function headerParts(model: HeaderModel): { repo: string; stats: string; filterLine: string } {
  const all = model.runs;
  const running = all.filter((r) => r.status === "running").length;
  const waiting = all.filter((r) => r.status === "waiting").length;
  const repo = `${c.gray(model.repoLabel)}${model.demo ? c.orange("  DEMO") : ""}${modelBadge(model.models)}`;
  const stats = c.gray(`${running} running · `) + (waiting > 0 ? c.orange(`${waiting} waiting`) : c.gray("0 waiting")) + c.gray(` · ${formatTotalCost(all)} `);
  const filterLine = model.filterActive
    ? `${c.white(" / ")}${model.filter}${c.inverse(" ")}`
    : model.filter
      ? c.gray(` / ${model.filter}  `) + c.darkGray("(Esc clears)")
      : c.darkGray(" / search");
  return { repo, stats, filterLine };
}

export function renderHeader(model: HeaderModel, width: number): string[] {
  const { repo, stats, filterLine } = headerParts(model);
  const title = `${c.bold(c.lightBlue(" ◆ agent-fab"))}  ${repo}`;
  return [spread(title, stats, width), model.autopilot ? spread(filterLine, model.autopilot, width) : fit(filterLine, width)];
}

export function renderBoard(model: BoardModel, width: number, height: number): string[] {
  const cards = groupCards(model.runs, model.tickets ?? [], model.filter);
  const allTickets = model.allTickets ?? model.tickets ?? [];
  const out: string[] = renderHeader(model, width);

  const [startCol, endCol] = visibleColumnRange(width, model.selectedColumn);
  const shown = BOARD_COLUMNS.slice(startCol, endCol);
  const gap = 1;
  const colWidth = Math.floor((width - gap * (shown.length - 1)) / shown.length);
  const bodyHeight = Math.max(0, height - out.length - 2);

  const columnsLines: string[][] = shown.map((col, idx) => {
    const colIndex = startCol + idx;
    const items: readonly { id: string }[] = cards[col.id];
    const color = COLUMN_COLOR[col.id];
    const isSelectedCol = colIndex === model.selectedColumn;
    // the backlog counts its open tickets; those an autopilot pass merged and the done ones below
    // them get counts of their own
    const held = model.held ?? new Map<string, string>();
    const isHeld = (item: { id: string }) => col.id === "backlog" && held.has(item.id) && !isDone(item as Ticket);
    const doneCount = col.id === "backlog" ? (items as Ticket[]).filter(isDone).length : 0;
    const heldCount = items.filter(isHeld).length;
    const count =
      c.gray(String(items.length - doneCount - heldCount)) + (heldCount > 0 ? c.cyan(` ◆${heldCount}`) : "") + (doneCount > 0 ? c.darkGray(` ✓${doneCount}`) : "");
    const header = `${color("●")} ${isSelectedCol ? c.bold(c.white(col.title)) : c.white(col.title)} ${count}`;
    const lines = [fit(` ${header}`, colWidth)];
    // the open pass comes first: a new one waits until it is taken over; on a board too short for
    // it and a ticket card below it, the header names it alone
    if (col.id === "backlog" && model.pass && bodyHeight - 1 - PASS_CARD_HEIGHT >= CARD_HEIGHT) lines.push(...renderPassCard(model.pass, colWidth));
    const selIndex = items.findIndex((r) => r.id === model.selectedId);
    // in the backlog a line stands above the first done ticket ("── done ──") and above the first
    // ticket of each autopilot pass ("── autopilot <pass> ──"); it counts with that card
    const firstDone = col.id === "backlog" ? (items as Ticket[]).findIndex(isDone) : -1;
    const lineAbove = (i: number): string | undefined => {
      if (i === firstDone) return "done";
      const item = items[i]!;
      if (!isHeld(item)) return undefined;
      const pass = held.get(item.id)!;
      const prev = items[i - 1];
      return prev && isHeld(prev) && held.get(prev.id) === pass ? undefined : `autopilot ${pass}`;
    };
    const heights = items.map((item, i) => cardHeight(item as RunState | Ticket, col.id, isHeld(item)) + (lineAbove(i) ? 1 : 0));
    // with cards below the window, its last line says "↓ n more": keep that line free of cards
    let [offset, end] = cardWindow(heights, selIndex, bodyHeight - lines.length);
    if (end < items.length) [offset, end] = cardWindow(heights, selIndex, bodyHeight - lines.length - 1);
    if (offset > 0) lines[0] = spread(lines[0]!, c.darkGray(`↑${offset} `), colWidth);
    const visible = items.slice(offset, end);
    for (const [i, item] of visible.entries()) {
      const selected = item.id === model.selectedId;
      const line = lineAbove(offset + i);
      if (line) lines.push(backlogLine(line, colWidth, line === "done" ? c.darkGray : c.cyan));
      lines.push(
        ...(col.id === "backlog"
          ? renderTicketCard(item as Ticket, colWidth, selected, runForTicket(item as Ticket, model.runs), isHeld(item) ? held.get(item.id) : undefined)
          : renderCard(item as RunState, col.id, colWidth, selected, model.now, deliveredTicket(item as RunState, allTickets))),
      );
    }
    const hidden = items.length - offset - visible.length;
    if (items.length === 0) lines.push(fit(c.darkGray(col.id === "backlog" ? "  – (.scratch/*/issues/*.md)" : "  –"), colWidth));
    while (lines.length < bodyHeight) lines.push(" ".repeat(colWidth));
    if (hidden > 0) lines[bodyHeight - 1] = fit(c.darkGray(`  ↓ ${hidden} more`), colWidth);
    return lines.slice(0, bodyHeight);
  });

  for (let row = 0; row < bodyHeight; row++) {
    out.push(fit(columnsLines.map((col) => col[row] ?? " ".repeat(colWidth)).join(" ".repeat(gap)), width));
  }

  const scrollHint = shown.length < BOARD_COLUMNS.length ? c.darkGray(` [${startCol + 1}-${endCol}/${BOARD_COLUMNS.length}]`) : "";
  const inBacklog = BOARD_COLUMNS[model.selectedColumn]?.id === "backlog";
  const quit = `${model.hasAutopilot ? "A autopilot  " : ""}v list  ${model.daemon ? "q detach  Q stop" : "q quit"}`;
  const keys = inBacklog
    ? ` ←→ column  ↑↓ ticket  ⏎ show ticket  s start run  n new ticket  N new run  t ${model.allDone ? "recent" : "all"} done  / search  ${quit}`
    : ` ←→ column  ↑↓ card  ⏎ details  n new ticket  N new run  w watch  s steer  a answer  m merge  u update  p PR  r resume  f finish  b budget  d discard  x abort  c check models  / search  ${quit}`;
  out.push(fit("", width));
  out.push(fit(c.gray(keys) + scrollHint, width));
  while (out.length < height) out.splice(out.length - 2, 0, " ".repeat(width));
  return out.slice(0, height);
}
