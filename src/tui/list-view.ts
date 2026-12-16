// The list: the board's main view. One block per feature, a line per ticket with the ticket's run on
// the same line, and the feature's autopilot pass on the block's head line; runs without a ticket
// in a block of their own at the end. Keys act on what the selected line shows, and the footer says
// on what (listKeys).

import { type AutoPass, type AutoTicket, choiceBlocker, emptyPass, meanTicketTime, passPlan, passStats, ticketTime } from "../board/auto.ts";
import { deliveredTicket, isDone, runForTicket, type Ticket } from "../board/backlog.ts";
import { sortRuns } from "../board/columns.ts";
import type { PastRun } from "../board/saved-runs.ts";
import { deliveryStateBlocker, inDelivery, inUpdate, prUrlOf } from "../engine/state.ts";
import type { RunState, RunStats } from "../engine/types.ts";
import { clock, heldByPass, passKeys } from "./autopilot-view.ts";
import { c, fit, formatCost, formatDuration, formatRunCost, formatTokens, SELECTED_BG, STRIPE_BG, spread, visibleWidth, withBg } from "./draw.ts";
import { type HeaderModel, headerParts, renderHeader } from "./header.ts";
import { deliveryBadge, diffText, elapsed, spinner, statusLine } from "./run-status.ts";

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
    const inPass = mergedIn.get(t.id);
    const past = inPass || isDone(t) ? input.pastRun?.(t.path, inPass?.run) : undefined;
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

// ---------------------------------------------------------------- Lines

function merged(p: AutoPass): number {
  return p.tickets.filter((t) => t.result === "merged").length;
}

/** How long a running pass may still start tickets: "7h 59m left", or "time up" while its last one finishes */
function timeLeft(p: AutoPass, now: number): string {
  const ms = p.deadline - now;
  return ms > 0 ? `${formatDuration(ms)} left` : "time up";
}

/** A pass on its feature's head line; `usage`: with the tokens (and cost) of its ended tickets */
export function passSummary(p: AutoPass, now: number, usage = true): string {
  const n = merged(p);
  // the mean time of its merged tickets, once it knows one
  const ms = meanTicketTime(p);
  const { tokens, cost } = passStats(p);
  const used = (usage && tokens > 0 ? ` · ${formatTokens(tokens)} tok` : "") + (usage && cost > 0 ? ` · ${formatCost(cost)}` : "");
  const mean = (ms !== undefined ? ` · ⌀ ${formatDuration(ms)}` : "") + used;
  switch (p.status) {
    case "running":
      return c.cyan(`⟳ autopilot ${p.id} · ${n} of ${p.maxTickets} merged${mean} · ${timeLeft(p, now)}`);
    case "finished":
      return c.green(`✓ autopilot ${p.id} · finished · ${n} merged${mean}`) + c.gray(n > 0 ? " · take it over" : " · start anew");
    default:
      return c.orange(`⏸ autopilot ${p.id} · ${p.reason ?? p.status} · ${n} merged${mean}`);
  }
}

/** The mark before a ticket or run */
function mark(row: Extract<ListRow, { kind: "ticket" | "run" }>): string {
  const run = row.run;
  if (row.kind === "ticket" && isDone(row.ticket) && !run) return row.ticket.status === "wontfix" ? c.gray("✗") : c.green("✓");
  if (run) {
    switch (run.status) {
      case "running":
        return c.blue("⟳");
      case "waiting":
        return c.orange("?");
      case "succeeded":
        return c.green("●");
      case "failed":
        return c.red("✗");
      case "cancelled":
        return c.gray("■");
      case "interrupted":
        return c.orange("⚠");
    }
  }
  if (row.kind === "run") return " ";
  if (row.checked) return c.cyan("☑");
  const t = row.ticket;
  if (row.held) return c.cyan("◆");
  if (row.plan) return c.cyan(row.plan === "next" ? "›" : "·");
  if (row.boxes) return c.gray("☐");
  if (t.state === "ready") return c.green("○");
  if (t.state === "blocked") return c.gray("⊘");
  return c.orange("◌");
}

/** What a run is doing or why it stopped, short enough for a line; `tokens`: they have no column of their own */
function runState(run: RunState, now: number, tokens: boolean): string {
  if (run.status !== "running") return statusLine(run, now);
  const node = run.currentNode ?? "–";
  if (run.currentType === "command") return c.yellow(`${spinner(now)} ${node}`);
  const line = statusLine(run, now);
  // a failed check the agent is fixing says so: keep that
  if (line.includes("✗")) return line;
  return c.blue(`${spinner(now)} ${node}`) + (tokens && run.stats.tokens > 0 ? c.gray(` · ${formatTokens(run.stats.tokens)} tok`) : "");
}

/** What a ticket without a run is: merged in a pass, planned, ready, blocked, done or else */
function ticketState(row: Extract<ListRow, { kind: "ticket" }>): string {
  const t = row.ticket;
  const notes = [t.uncommitted ? c.orange("not committed") : "", t.warnings.length > 0 ? c.orange(`⚠ ${t.warnings[0]}`) : ""].filter(Boolean);
  const head = isDone(t)
    ? c.gray(t.status)
    : row.held
      ? c.cyan(`merged in pass ${row.held}`)
      : row.plan
        ? c.cyan(row.plan)
        : t.state === "ready"
          ? c.green("ready")
          : t.state === "blocked"
            ? c.gray(`waits for ${t.openBlockers.join(", ")}`)
            : c.orange(t.status || "no status");
  return [head, ...notes].join(c.darkGray(" · "));
}

/**
 * The table's columns for a width: the mark, START (when the run started, from 90 columns), NO,
 * TICKET, STATUS, ELAPSED with RUN (from 80 columns), between them TOKENS (from 100) and, if some
 * line has one, COST (from 110); the title takes what is left
 */
function columns(width: number, costs: boolean): { start: number; title: number; state: number; tokens: number; cost: number; tail: number } {
  const start = width >= 90 ? 7 : 0;
  const tokens = width >= 100 ? 7 : 0;
  const cost = costs && width >= 110 ? 8 : 0;
  const tail = width >= 80 ? 17 : 0;
  // "▶ ○  " before START
  const fixed = 5 + start + 4 + 2 + tokens + cost + tail;
  const state = Math.min(48, Math.max(14, Math.floor((width - fixed) * 0.42)));
  return { start, title: Math.max(8, width - fixed - state), state, tokens, cost, tail };
}

/** What a line's run used: the run's own count, or what the pass or the run's file kept of it */
function rowStats(row: ListRow): RunStats | undefined {
  return rowRun(row)?.stats ?? (row.kind === "ticket" ? (row.inPass?.stats ?? row.past?.stats) : undefined);
}

/**
 * When the run of a ticket started and how long it took, after the run left the list. A done ticket
 * goes by the run's file, which leaves out the time the run lay interrupted; one merged in an open
 * pass by what the pass kept, as the mean on the pass's line does
 */
function ranAt(row: TicketRow): { startedAt?: number; tookMs?: number } {
  const { inPass, past } = row;
  if (past && (isDone(row.ticket) || !inPass)) return { startedAt: past.startedAt, ...(past.workedMs !== undefined ? { tookMs: past.workedMs } : {}) };
  const tookMs = inPass ? ticketTime(inPass) : undefined;
  return { ...(inPass?.startedAt !== undefined ? { startedAt: inPass.startedAt } : {}), ...(tookMs !== undefined ? { tookMs } : {}) };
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

/** When a run started: the time today, else the day */
function startedAt(ms: number, now: number): string {
  return now - ms < 18 * 3_600_000 ? clock(ms) : new Date(ms).toLocaleDateString("en", { month: "short", day: "numeric" });
}

/** The table's head line, above the features */
export function columnHead(width: number, costs = false): string {
  const col = columns(width, costs);
  const usage = (col.tokens ? " TOKENS" : "") + (col.cost ? "    COST" : "");
  const tail = col.tail ? ` ${"ELAPSED".padStart(7)}${usage} ${fit("RUN", 8)}` : "";
  return fit(c.darkGray(`     ${col.start ? fit("START", col.start) : ""}${fit("NO", 4)}${fit("TICKET", col.title)}  ${fit("STATUS", col.state)}${tail}`), width);
}

function itemLine(row: Extract<ListRow, { kind: "ticket" | "run" }>, width: number, selected: boolean, now: number, costs: boolean): string {
  const run = row.run;
  const col = columns(width, costs);
  const number = row.kind === "ticket" ? row.ticket.number : "";
  const title = row.kind === "ticket" ? row.ticket.title : row.run.title;
  const dim = row.kind === "ticket" && !run && (isDone(row.ticket) || row.held !== undefined || row.ticket.state === "blocked");
  const titleColor = selected ? (s: string) => c.bold(c.white(s)) : dim ? c.gray : c.white;
  const state = run ? (row.kind === "ticket" && row.delivered ? c.green(`✓ delivered · ${row.ticket.status}`) : runState(run, now, col.tokens === 0)) : ticketState(row as Extract<ListRow, { kind: "ticket" }>);
  const ran = row.kind === "ticket" && !run ? ranAt(row) : undefined;
  const began = run ? run.createdAt : ran?.startedAt;
  const start = col.start ? c.gray(fit(began !== undefined ? startedAt(began, now) : "", col.start)) : "";
  const left = `${selected ? c.bold(c.white("▶")) : " "} ${mark(row)}  ${start}${c.gray(fit(number, 4))}`;
  const time = run ? elapsed(run, now) : ran?.tookMs !== undefined ? formatDuration(ran.tookMs) : "";
  const id = run?.id ?? (row.kind === "ticket" ? row.past?.id : undefined);
  // no tokens yet: an agent may report them only once its stage ends
  const stats = rowStats(row);
  const used = stats !== undefined && stats.tokens > 0;
  const tokens = col.tokens ? (used ? formatTokens(stats.tokens) : "").padStart(col.tokens) : "";
  const cost = col.cost ? (stats && stats.cost > 0 ? formatCost(stats.cost) : used ? "?" : "").padStart(col.cost) : "";
  const right = col.tail === 0 ? "" : ` ${c.gray(`${time.padStart(7)}${tokens}${cost}`)} ${c.darkGray(fit(id ? `#${id}` : "", 8))}`;
  return fit(`${left}${titleColor(fit(title, col.title))}  ${fit(state, col.state)}${right}`, width);
}

function rowLine(row: ListRow, width: number, selected: boolean, now: number, costs: boolean): string {
  const sel = selected ? c.bold(c.white("▶")) : " ";
  switch (row.kind) {
    case "feature": {
      const waiting = (row.waiting > 0 ? c.orange(` · ${row.waiting} waiting`) : "") + (row.checked > 0 ? c.cyan(` · ${row.checked} checked`) : "");
      const head = `${sel}${c.gray(row.folded ? "▸" : "▾")} ${c.bold(c.white(row.feature))}  ${c.gray(`${row.open} open · ${row.done} done`)}${waiting}`;
      if (!row.pass) return fit(head, width);
      // what the pass used is the first to go when the line gets short
      const full = passSummary(row.pass, now);
      const summary = visibleWidth(head) + visibleWidth(full) + 2 <= width ? full : passSummary(row.pass, now, false);
      return spread(head, `${summary} `, width);
    }
    case "done": {
      const { tokens, cost } = row.stats;
      const key = row.shown ? "t hide " : "t show ";
      let text = `${sel} ${c.gray("✓")}  ${" ".repeat(columns(width, costs).start + 4)}${c.gray(`${row.count} done`)}`;
      const parts = [row.meanMs !== undefined ? `⌀ ${formatDuration(row.meanMs)}` : "", tokens > 0 ? `${formatTokens(tokens)} tok` : "", cost > 0 ? formatCost(cost) : ""];
      for (const part of parts.filter(Boolean)) {
        // the last ones go when the line gets short
        if (visibleWidth(text) + 3 + visibleWidth(part) + 2 + key.length > width) break;
        text += c.gray(` · ${part}`);
      }
      return spread(text, c.darkGray(key), width);
    }
    case "runs":
      return fit(` ${c.gray("▾")} ${c.bold(c.white("runs without ticket"))}  ${c.gray(String(row.count))}`, width);
    default:
      return itemLine(row, width, selected, now, costs);
  }
}

// ---------------------------------------------------------------- Keys

/** The keys for a run, named after it (#id) where they change or drop it */
export function runKeys(run: RunState, delivered = false): string[] {
  const id = `#${run.id}`;
  const versions = (run.versions?.length ?? 0) > 0;
  const pr = prUrlOf(run) !== undefined;
  const p = deliveryStateBlocker(run) === undefined && run.diff?.files !== 0 ? ["p PR"] : [];
  switch (run.status) {
    case "running":
      return ["⏎ run", "w watch", "s steer", "f finish", "b budget", `x cancel ${id}`];
    case "waiting":
      return ["a answer", "⏎ run", `x cancel ${id}`];
    case "interrupted":
    case "cancelled":
      return [`r resume ${id}`, ...(versions && !pr ? ["m merge"] : []), "⏎ run", `d discard ${id}`];
  }
  if (delivered) return ["⏎ run", `d done ${id}`];
  if (run.status === "failed" && inDelivery(run)) return [...(pr ? [] : ["m merge"]), ...p, "⏎ run", `d discard ${id}`];
  if (pr) return ["⏎ run", `d discard ${id}`];
  if (run.status === "failed" && inUpdate(run)) return ["u update", "m merge", "⏎ run", `d discard ${id}`];
  if (run.status === "succeeded" && (run.baseStatus?.behind ?? 0) > 0) return ["u update", ...p, "D diff", `d discard ${id}`];
  if (run.status === "succeeded") return ["m merge", ...p, "D diff", "⏎ run", `d discard ${id}`];
  return [...(versions ? ["m merge"] : []), "⏎ run", "D diff", `d discard ${id}`];
}

/** The keys for a pass on its feature's head line; `runOnBoard`: its run is still on the list */
export function passLineKeys(pass: AutoPass, runOnBoard: boolean): string[] {
  const can = passKeys(pass, runOnBoard);
  return [
    ...(can.stop ? ["x stop pass"] : []),
    ...(can.resume ? ["r resume pass"] : []),
    ...(can.takeOver && merged(pass) > 0 ? ["m merge pass", "p PR"] : []),
    ...(can.takeOver ? ["d discard pass"] : can.runFirst ? [`d discard pass and #${pass.current}`] : []),
    ...(emptyPass(pass) && !runOnBoard ? [`s new pass over ${pass.feature}`] : []),
    "⏎ pass log",
  ];
}

export interface ListKeysContext {
  hasAutopilot: boolean;
  /** Tickets checked for a pass, in every feature */
  checked?: number;
  daemon: boolean;
  /** The run of a pass is still on the list */
  onBoard: (runId: string) => boolean;
}

/** The footer: the keys for the selected line first, then the ones that work everywhere */
export function listKeys(row: ListRow | undefined, ctx: ListKeysContext): string {
  const own: string[] = [];
  const checked = ctx.checked ?? 0;
  // checked tickets: s starts the autopilot over them, from any line
  const overChecked = ctx.hasAutopilot && checked > 0 ? [`s autopilot over ${checked} checked`, "esc clear checks"] : [];
  // then s is not steer: w is
  const forRun = (run: RunState, delivered?: boolean) => runKeys(run, delivered).filter((k) => !overChecked.length || k !== "s steer");
  if (row?.kind === "feature") {
    if (row.pass) own.push(...passLineKeys(row.pass, row.pass.current !== undefined && ctx.onBoard(row.pass.current)).filter((k) => !overChecked.length || !k.startsWith("s ")));
    else if (ctx.hasAutopilot && row.open > 0 && checked === 0) own.push(`s autopilot over ${row.feature}`);
    own.push(`space ${row.folded ? "unfold" : "fold"}`, ...overChecked);
  } else if (row?.kind === "ticket") {
    if (row.run) own.push(...forRun(row.run, row.delivered), "i ticket", ...overChecked);
    else {
      own.push(...(row.past ? ["⏎ run", "i ticket"] : ["⏎ ticket"]));
      const t = row.ticket;
      if (!overChecked.length && t.state === "ready" && !row.held && !row.plan && !t.uncommitted && !isDone(t)) own.push("s start");
      if (row.checkable && ctx.hasAutopilot) own.push(`space ${row.checked ? "uncheck" : "check"}`);
      own.push(...overChecked);
    }
  } else if (row?.kind === "done") own.push(row.shown ? "t hide done" : "t show done", ...overChecked);
  else if (row?.kind === "run") own.push(...forRun(row.run), ...overChecked);
  const all = ["tab next for you", "n new ticket", "/ search", ctx.daemon ? "q detach  Q stop" : "q quit"];
  return ` ${[...own, ...all].join("  ")}`;
}

// ---------------------------------------------------------------- View

export interface ListModel extends HeaderModel {
  rows: ListRow[];
  /** Index of the selected line, -1 for none */
  selected: number;
  now: number;
  keys: string;
  /** The line above the keys: a message for a while, else the last event (see lastEvent) */
  ticker?: string;
  /** false: no background on every other line and on the selected one (for light terminal themes) */
  zebra?: boolean;
}

/**
 * Which lines get the zebra stripe: every other ticket or run line, counted afresh below each
 * feature's head line, its done line and the runs line, so a stripe never moves while scrolling
 */
export function zebraStripes(rows: readonly ListRow[]): boolean[] {
  let n = 0;
  return rows.map((row) => {
    if (row.kind === "feature" || row.kind === "done" || row.kind === "runs") {
      n = 0;
      return false;
    }
    return n++ % 2 === 1;
  });
}

// ---------------------------------------------------------------- Detail and ticker

const dot = c.darkGray(" · ");

/** What a run does or did, for the detail line: stage, versions and time budget, branch, diff, agent, tokens, the question or the error */
function runDetail(run: RunState, now: number): string[] {
  const stage = run.history.at(-1);
  const parts = [c.darkGray(`#${run.id}`), c.gray(run.workflowName)];
  if (run.status === "waiting" && run.pending) parts.push(c.orange(`? ${run.pending.title}${run.pending.message ? `: ${run.pending.message}` : ""}`));
  else if (run.status === "failed" && run.error) parts.push(c.red(`✗ ${run.error}`));
  else if (stage) parts.push(c.white(`${stage.nodeId}${stage.visit > 1 ? ` (visit ${stage.visit})` : ""}`) + (stage.summary ? c.gray(` ${stage.summary}`) : ""));
  const delivery = deliveryBadge(run, now);
  if (delivery) parts.push(delivery);
  parts.push(c.gray(`${run.branch} ← ${run.baseBranch}`));
  if (run.diff && run.diff.files > 0) parts.push(diffText(run));
  const agent = [run.agent, run.model].filter(Boolean).join(" ");
  if (agent) parts.push(c.gray(agent));
  if (run.stats.tokens > 0) parts.push(c.gray(`${formatTokens(run.stats.tokens)} tok · ${formatRunCost(run.stats)}`));
  return parts;
}

/** The detail line: what the selected line holds beyond its columns */
export function rowDetail(row: ListRow | undefined, now = Date.now()): string {
  if (!row) return "";
  switch (row.kind) {
    case "feature": {
      const p = row.pass;
      if (!p) return [c.white(row.feature), c.gray(`${row.open} open · ${row.done} done`), c.gray(`.scratch/${row.feature}/issues`)].join(dot);
      const only = p.only ? c.gray(`only ${p.only.map((id) => id.slice(id.lastIndexOf("/") + 1)).join(", ")}`) : "";
      return [c.white(`pass ${p.id}`), c.gray(`${p.branch} ← ${p.from}`), c.gray(`started ${clock(p.startedAt)}`), p.status === "running" ? c.gray(`until ${clock(p.deadline)}`) : "", only, p.reason ? c.gray(p.reason) : ""].filter(Boolean).join(dot);
    }
    case "done":
      return c.gray(`${row.count} done in ${row.feature}`);
    case "runs":
      return "";
    case "run":
      return [...runDetail(row.run, now), c.white(row.run.title)].join(dot);
    case "ticket": {
      const t = row.ticket;
      if (row.run) return [...runDetail(row.run, now), c.white(`${t.number} ${t.title}`)].join(dot);
      const parts = [c.white(`${t.number} ${t.title}`)];
      if (t.blockedBy.length > 0) parts.push(c.gray(`after ${t.blockedBy.join(", ")}`));
      if (t.criteria.total > 0) parts.push(c.gray(`criteria ${t.criteria.done}/${t.criteria.total}`));
      if (t.workflow) parts.push(c.gray(t.workflow));
      parts.push(c.gray(t.status || "no status"), c.darkGray(t.path));
      return parts.join(dot);
    }
  }
}

/**
 * The last thing that happened, for the ticker: a run starting a stage, asking or ending, or a pass
 * starting or ending; "" if nothing did
 */
export function lastEvent(runs: readonly RunState[], passes: readonly AutoPass[], now: number): string {
  let at = 0;
  let text = "";
  const consider = (time: number | undefined, what: string) => {
    if (time !== undefined && time > at) {
      at = time;
      text = what;
    }
  };
  for (const run of runs) {
    const name = `#${run.id} ${run.title}`;
    const stage = run.history.at(-1);
    if (stage) consider(stage.startedAt, `${name} → ${stage.nodeId}`);
    if (run.status === "waiting" && run.pending && stage) consider(stage.startedAt + 1, `${name} asks: ${run.pending.title}`);
    if (run.finishedAt !== undefined) consider(run.finishedAt, `${name}: ${run.status}`);
    else consider(run.createdAt, `${name} started`);
  }
  for (const p of passes) {
    consider(p.startedAt, `autopilot ${p.id} started over ${p.feature}`);
    if (p.endedAt !== undefined) consider(p.endedAt, `autopilot ${p.id} ${p.status}${p.reason ? `: ${p.reason}` : ""}`);
  }
  return at > 0 ? `${c.gray(startedAt(at, now))}  ${c.white(text)}` : "";
}

/** Which lines fit into `space`, as [start, end): from the top, scrolled just far enough to show the selected one */
export function rowWindow(total: number, selected: number, space: number): [number, number] {
  if (total <= space) return [0, total];
  const window = (start: number): number => {
    const room = space - (start > 0 ? 1 : 0);
    const end = Math.min(total, start + room);
    return end < total ? end - 1 : end;
  };
  let start = 0;
  while (start < selected && window(start) <= selected) start++;
  return [start, window(start)];
}

/** "AGENT-FAB" five pixels high, in half blocks: the list's title where there is room for it */
export const BANNER = [
  "▄▀▄ █▀▀ █▀▀ █▄ █ ▀█▀    █▀▀ ▄▀▄ █▀▄",
  "█▀█ █ █ █▀  █ ▀█  █  ▀▀ █▀  █▀█ █▀▄",
  "▀ ▀ ▀▀▀ ▀▀▀ ▀  ▀  ▀     ▀   ▀ ▀ ▀▀ ",
];
/** The banner shows from this size on; smaller terminals keep the two-line header */
export const BANNER_MIN_WIDTH = 72;
export const BANNER_MIN_HEIGHT = 24;

/**
 * The list's header: the banner with the run counts beside it, then the repo and the search, on
 * a terminal of at least BANNER_MIN_WIDTH × BANNER_MIN_HEIGHT; else the two-line header
 */
export function listHeader(model: HeaderModel, width: number, height: number): string[] {
  if (width < BANNER_MIN_WIDTH || height < BANNER_MIN_HEIGHT) return renderHeader(model, width);
  const { repo, stats, filterLine } = headerParts(model);
  // the search shares its line with the repo: a long repo path is cut, not what is typed
  const room = width - 3 - visibleWidth(filterLine);
  const where = visibleWidth(repo) > room ? fit(repo, Math.max(0, room)) : repo;
  return [spread(` ${c.cyan(BANNER[0]!)}`, stats, width), fit(` ${c.cyan(BANNER[1]!)}`, width), fit(` ${c.cyan(BANNER[2]!)}`, width), fit(` ${where}  ${filterLine}`, width)];
}

export function renderList(model: ListModel, width: number, height: number): string[] {
  const out = listHeader(model, width, height);
  const costs = hasCosts(model.rows);
  out.push(columnHead(width, costs));
  // below the lines: a rule, the selected line's detail, the ticker, the keys
  const body = Math.max(1, height - out.length - 4);
  const [start, end] = rowWindow(model.rows.length, Math.max(0, model.selected), body);
  if (start > 0) out.push(fit(c.darkGray(`   ↑ ${start} more`), width));
  const zebra = model.zebra !== false;
  const stripes = zebra ? zebraStripes(model.rows) : [];
  for (let i = start; i < end; i++) {
    const line = rowLine(model.rows[i]!, width, i === model.selected, model.now, costs);
    out.push(zebra && i === model.selected ? withBg(line, SELECTED_BG) : stripes[i] ? withBg(line, STRIPE_BG) : line);
  }
  if (end < model.rows.length) out.push(fit(c.darkGray(`   ↓ ${model.rows.length - end} more`), width));
  if (model.rows.length === 0) out.push(fit(c.darkGray(model.filter ? "   nothing matches the search" : "   no tickets (.scratch/*/issues/*.md) and no runs: n new ticket"), width));
  while (out.length < height - 4) out.push(" ".repeat(width));
  out.push(c.darkGray("─".repeat(width)));
  out.push(fit(` ${rowDetail(model.selected >= 0 ? model.rows[model.selected] : undefined, model.now)}`, width));
  out.push(fit(` ${model.ticker ?? ""}`, width));
  out.push(fit(c.gray(model.keys), width));
  return out.slice(0, height);
}
