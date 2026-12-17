// The lines of the ticket list, which both boards draw (src/tui/list-view.ts, opentui-board/): one
// block per feature, a line per ticket with the ticket's run on it, and the feature's autopilot pass
// on the block's head line; runs without a ticket in a block of their own at the end.

import { type AutoPass, type AutoTicket, choiceBlocker, passPlan, ticketTime } from "./auto.ts";
import { deliveredTicket, isDone, runForTicket, type Ticket } from "./backlog.ts";
import { sortRuns } from "./columns.ts";
import type { PastRun } from "./saved-runs.ts";
import type { RunState, RunStats } from "../engine/types.ts";

/**
 * The tickets merged in an open pass, and the pass: done on its branch, still open in the checkout
 * until the pass is taken over (A). The list marks them ◆.
 */
export function heldByPass(passes: readonly AutoPass[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of passes) {
    if (p.closed) continue;
    for (const t of p.tickets) if (t.result === "merged") out.set(t.id, p.id);
  }
  return out;
}

export type ListRow =
  /** A feature's head line: its counts and its open autopilot pass */
  | { kind: "feature"; id: string; feature: string; open: number; done: number; folded: boolean; pass?: AutoPass; waiting: number; checked: number }
  /** A ticket, its newest run, and where an open pass has it: merged (held), next or planned */
  | {
      kind: "ticket";
      id: string;
      feature: string;
      ticket: Ticket;
      run?: RunState;
      held?: string;
      plan?: "next" | "planned";
      delivered?: boolean;
      /** A pass could run it, so it can be checked (space); see choiceBlocker */
      checkable?: boolean;
      checked?: boolean;
      /** Some ticket of its feature is checked: the checkable ones show a box */
      boxes?: boolean;
      /** Merged by a pass the board knows (open, or the last one): when its run started, how long it took and what it used */
      inPass?: AutoTicket;
      /** Merged or done, and its run left the board: that run, whose path can still be looked at */
      past?: PastRun;
    }
  /** A feature's done tickets as one line, with their mean time and what they used; with `shown` they follow it */
  | { kind: "done"; id: string; feature: string; count: number; shown: boolean; meanMs?: number; stats: RunStats }
  /** The head of the runs without a ticket line (not selectable) */
  | { kind: "runs"; id: string; count: number }
  | { kind: "run"; id: string; run: RunState };

export interface ListInput {
  /** Every ticket, done ones included */
  tickets: readonly Ticket[];
  runs: readonly RunState[];
  passes: readonly AutoPass[];
  /** t: the done tickets of each feature follow its "✓ n done" line */
  allDone: boolean;
  filter: string;
  /** Features folded or unfolded by hand (space); otherwise a feature with nothing open is folded */
  folds: ReadonlyMap<string, boolean>;
  /** Tickets checked for an autopilot pass (space) */
  checked?: ReadonlySet<string>;
  /** The saved run that did a ticket (see SavedRuns.past) */
  pastRun?: (path: string, run?: string) => PastRun | undefined;
}

type TicketRow = Extract<ListRow, { kind: "ticket" }>;

const RUNS_ID = "runs:";
export const featureId = (feature: string) => `feature:${feature}`;

const byNumber = (a: Ticket, b: Ticket) => a.number.localeCompare(b.number, undefined, { numeric: true });

function matches(hay: string, filter: string): boolean {
  if (!filter) return true;
  const text = hay.toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((t) => text.includes(t));
}

function matchesFilter(run: RunState, filter: string): boolean {
  return matches(`${run.title} ${run.repoName} ${run.workflowName} ${run.currentNode ?? ""} ${run.id}`, filter);
}

function ticketMatchesFilter(ticket: Ticket, filter: string): boolean {
  return matches(`${ticket.title} ${ticket.feature} ${ticket.number} ${ticket.status} ${ticket.id}`, filter);
}

/** The run of a line, if it has one */
export function rowRun(row: ListRow | undefined): RunState | undefined {
  return row?.kind === "run" ? row.run : row?.kind === "ticket" ? row.run : undefined;
}

/** The feature a line belongs to (none for runs without a ticket) */
export function rowFeature(row: ListRow | undefined): string | undefined {
  return row && "feature" in row ? row.feature : undefined;
}

/** Lines the selection can rest on: all but the head of the runs without a ticket */
export function selectable(row: ListRow): boolean {
  return row.kind !== "runs";
}

/**
 * The lines of the list: features with something open or running first, then the others, each by
 * name; in a feature the tickets its open pass merged (in that order), then the rest by number,
 * then the done ones as one line. Runs whose ticket shows no other run come last.
 */
export function buildRows(input: ListInput): ListRow[] {
  const runs = input.runs.filter((r) => !r.merged);
  const open = input.passes.filter((p) => !p.closed);
  const held = heldByPass(input.passes);
  // the tickets the passes merged, newest pass first: their times, after the runs left the list;
  // what a discarded pass merged is gone with its branch
  const mergedIn = new Map<string, AutoTicket>();
  for (const p of input.passes) {
    if (p.closed === "discarded") continue;
    for (const t of p.tickets) if (t.result === "merged" && !mergedIn.has(t.id)) mergedIn.set(t.id, t);
  }
  const features = new Map<string, Ticket[]>();
  for (const t of input.tickets) features.set(t.feature, [...(features.get(t.feature) ?? []), t]);
  // an open pass shows also while its tickets are not in the checkout, e.g. on another branch
  for (const p of open) if (!features.has(p.feature)) features.set(p.feature, []);
  const onTicket = new Set<string>();
  const blocks = [...features.entries()].map(([feature, tickets]) => {
    const pass = open.find((p) => p.feature === feature && p.status === "running") ?? open.find((p) => p.feature === feature);
    const entries = tickets.map((ticket) => ({ ticket, run: runForTicket(ticket, runs) }));
    for (const e of entries) if (e.run) onTicket.add(e.run.id);
    const active = pass !== undefined || entries.some((e) => !isDone(e.ticket) || e.run);
    return { feature, tickets, pass, entries, active };
  });
  blocks.sort((a, b) => Number(b.active) - Number(a.active) || a.feature.localeCompare(b.feature));

  const mergedBy = (t: Ticket) => {
    const merged = mergedIn.get(t.id);
    // a done ticket goes by the last run that did it, which may be a later one than the pass's
    const past = (isDone(t) ? input.pastRun?.(t.path) : undefined) ?? (merged ? input.pastRun?.(t.path, merged.run) : undefined);
    const inPass = past && merged?.run !== undefined && past.id !== merged.run ? undefined : merged;
    return { ...(inPass ? { inPass } : {}), ...(past ? { past } : {}) };
  };

  const rows: ListRow[] = [];
  for (const { feature, tickets, pass, entries, active } of blocks) {
    const visible = entries.filter((e) => ticketMatchesFilter(e.ticket, input.filter) || (e.run !== undefined && matchesFilter(e.run, input.filter)));
    if (input.filter && visible.length === 0) continue;
    const folded = input.folds.get(feature) ?? !active;
    const done = tickets.filter(isDone).length;
    // also while folded, it says how many of its runs wait for an answer
    const waiting = entries.filter((e) => e.run?.status === "waiting").length;
    const checked = tickets.filter((t) => input.checked?.has(t.id)).length;
    rows.push({ kind: "feature", id: featureId(feature), feature, open: tickets.length - done, done, folded, waiting, checked, ...(pass ? { pass } : {}) });
    if (folded) continue;

    // a running pass: the tickets it would take next, as far as its limit goes
    const plan = new Map<string, "next" | "planned">();
    if (pass) for (const [i, t] of passPlan(pass, input.tickets, runs, held).entries()) plan.set(t.id, i === 0 ? "next" : "planned");
    const mergedOrder = (pass?.tickets ?? []).filter((t) => t.result === "merged").map((t) => t.id);
    const rank = (t: Ticket) => (held.has(t.id) ? mergedOrder.indexOf(t.id) : mergedOrder.length);
    // a done ticket with a run stays among the open ones: the run still wants a decision
    const current = visible.filter((e) => !isDone(e.ticket) || e.run).sort((a, b) => rank(a.ticket) - rank(b.ticket) || byNumber(a.ticket, b.ticket));
    for (const { ticket, run } of current) {
      const delivered = run !== undefined && deliveredTicket(run, input.tickets) !== undefined;
      const at = plan.get(ticket.id);
      // one a running pass takes in turn is neither started by hand nor checked for another pass
      const checkable = !run && !held.has(ticket.id) && !at && choiceBlocker(ticket) === undefined;
      rows.push({
        kind: "ticket",
        id: ticket.id,
        feature,
        ticket,
        ...(run ? { run } : {}),
        ...(held.has(ticket.id) && !isDone(ticket) ? { held: held.get(ticket.id)! } : {}),
        ...(at ? { plan: at } : {}),
        ...(delivered ? { delivered } : {}),
        ...(checkable ? { checkable } : {}),
        ...(checkable && input.checked?.has(ticket.id) ? { checked: true } : {}),
        ...(checkable && checked > 0 ? { boxes: true } : {}),
        ...(!run ? mergedBy(ticket) : {}),
      });
    }
    const finished = visible.filter((e) => isDone(e.ticket) && !e.run).map((e) => e.ticket).sort(byNumber);
    if (finished.length > 0) {
      const lines = finished.map((ticket): TicketRow => ({ kind: "ticket", id: ticket.id, feature, ticket, ...mergedBy(ticket) }));
      rows.push({ kind: "done", id: `done:${feature}`, feature, count: finished.length, shown: input.allDone, ...sumUp(lines) });
      if (input.allDone) rows.push(...lines);
    }
  }

  const others = sortRuns(runs.filter((r) => !onTicket.has(r.id) && matchesFilter(r, input.filter)));
  if (others.length > 0) {
    rows.push({ kind: "runs", id: RUNS_ID, count: others.length });
    for (const run of others) rows.push({ kind: "run", id: run.id, run });
  }
  return rows;
}

/** The line a selection (a line's id, or the id of a run on a line) rests on; -1 if none */
export function findRow(rows: readonly ListRow[], id: string | undefined): number {
  if (id === undefined) return -1;
  const own = rows.findIndex((r) => r.id === id);
  return own !== -1 ? own : rows.findIndex((r) => rowRun(r)?.id === id);
}

/** The next selectable line from `from` in a direction, stopping at the ends */
export function stepRow(rows: readonly ListRow[], from: number, dir: -1 | 1): number {
  for (let i = from + dir; i >= 0 && i < rows.length; i += dir) if (selectable(rows[i]!)) return i;
  return from;
}

/** A line that waits for you: a run asking or finished, or a pass that ended and is not taken over */
export function wantsYou(row: ListRow): boolean {
  if (row.kind === "feature") return (row.pass !== undefined && row.pass.status !== "running") || (row.folded && row.waiting > 0);
  const run = rowRun(row);
  return run !== undefined && run.status !== "running";
}

/** tab: the next line that waits for you after `from`, round the end; `from` if there is none */
export function nextWanting(rows: readonly ListRow[], from: number): number {
  for (let n = 1; n <= rows.length; n++) {
    const i = (from + n) % rows.length;
    if (wantsYou(rows[i]!)) return i;
  }
  return from;
}

/** What a line's run used: the run's own count, or what the pass or the run's file kept of it */
export function rowStats(row: ListRow): RunStats | undefined {
  return rowRun(row)?.stats ?? (row.kind === "ticket" ? (row.inPass?.stats ?? row.past?.stats) : undefined);
}

/** When the run of a ticket started and how long it worked, after the run left the list */
export function ranAt({ inPass, past }: TicketRow): { startedAt: number | undefined; tookMs: number | undefined } {
  return { startedAt: inPass?.startedAt ?? past?.startedAt, tookMs: inPass?.workedMs ?? past?.workedMs ?? (inPass ? ticketTime(inPass) : undefined) };
}

/** The mean time of done tickets and what they used together, for those whose run is known */
function sumUp(rows: readonly TicketRow[]): { meanMs?: number; stats: RunStats } {
  const times = rows.map((r) => ranAt(r).tookMs).filter((ms) => ms !== undefined);
  const stats = { tokens: 0, cost: 0 };
  for (const r of rows) {
    stats.tokens += rowStats(r)?.tokens ?? 0;
    stats.cost += rowStats(r)?.cost ?? 0;
  }
  return { ...(times.length > 0 ? { meanMs: times.reduce((a, b) => a + b, 0) / times.length } : {}), stats };
}

/** Some line has a cost, so the COST column is worth its room (an own model has no prices) */
export function hasCosts(rows: readonly ListRow[]): boolean {
  return rows.some((r) => (rowStats(r)?.cost ?? 0) > 0);
}
