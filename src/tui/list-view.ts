// The list: the board's main view. One block per feature, a line per ticket with the ticket's run on
// the same line, and the feature's autopilot pass on the block's head line; runs without a ticket
// in a block of their own at the end. Keys act on what the selected line shows, and the footer says
// on what (listKeys). The kanban board (board-view.ts) stays behind v for now.

import { type AutoPass, choiceBlocker, emptyPass, planPass } from "../board/auto.ts";
import { deliveredTicket, isDone, runForTicket, type Ticket } from "../board/backlog.ts";
import { sortRuns } from "../board/columns.ts";
import { deliveryStateBlocker, inDelivery, inUpdate, prUrlOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { clock, heldByPass, passKeys } from "./autopilot-view.ts";
import { type HeaderModel, matchesFilter, renderHeader, ticketMatchesFilter } from "./board-view.ts";
import { elapsed, spinner, statusLine } from "./cards.ts";
import { c, fit, formatTokens, spread } from "./draw.ts";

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
    }
  /** A feature's done tickets as one line; with `shown` they follow it */
  | { kind: "done"; id: string; feature: string; count: number; shown: boolean }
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
}

const RUNS_ID = "runs:";
export const featureId = (feature: string) => `feature:${feature}`;

const byNumber = (a: Ticket, b: Ticket) => a.number.localeCompare(b.number, undefined, { numeric: true });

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
  const features = new Map<string, Ticket[]>();
  for (const t of input.tickets) features.set(t.feature, [...(features.get(t.feature) ?? []), t]);
  const onTicket = new Set<string>();
  const blocks = [...features.entries()].map(([feature, tickets]) => {
    const pass = open.find((p) => p.feature === feature && p.status === "running") ?? open.find((p) => p.feature === feature);
    const entries = tickets.map((ticket) => ({ ticket, run: runForTicket(ticket, runs) }));
    for (const e of entries) if (e.run) onTicket.add(e.run.id);
    const active = pass !== undefined || entries.some((e) => !isDone(e.ticket) || e.run);
    return { feature, tickets, pass, entries, active };
  });
  blocks.sort((a, b) => Number(b.active) - Number(a.active) || a.feature.localeCompare(b.feature));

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
    if (pass?.status === "running") {
      const merged = pass.tickets.filter((t) => t.result === "merged").length;
      const left = pass.maxTickets - merged - (pass.current ? 1 : 0);
      // planned as if each merges, as the plan before the start: the running one too
      const inPass = pass.tickets.filter((t) => t.result === "merged" || t.result === "running").map((t) => t.id);
      const only = pass.only ? new Set(pass.only) : undefined;
      if (left > 0) for (const [i, t] of planPass(input.tickets, feature, runs, left, held, inPass, only).order.entries()) plan.set(t.id, i === 0 ? "next" : "planned");
    }
    const mergedOrder = (pass?.tickets ?? []).filter((t) => t.result === "merged").map((t) => t.id);
    const rank = (t: Ticket) => (held.has(t.id) ? mergedOrder.indexOf(t.id) : mergedOrder.length);
    // a done ticket with a run stays among the open ones: the run still wants a decision
    const current = visible.filter((e) => !isDone(e.ticket) || e.run).sort((a, b) => rank(a.ticket) - rank(b.ticket) || byNumber(a.ticket, b.ticket));
    for (const { ticket, run } of current) {
      const delivered = run !== undefined && deliveredTicket(run, input.tickets) !== undefined;
      const at = plan.get(ticket.id);
      const checkable = !run && !held.has(ticket.id) && choiceBlocker(ticket) === undefined;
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
      });
    }
    const finished = visible.filter((e) => isDone(e.ticket) && !e.run).map((e) => e.ticket);
    if (finished.length > 0) {
      rows.push({ kind: "done", id: `done:${feature}`, feature, count: finished.length, shown: input.allDone });
      if (input.allDone) for (const ticket of finished.sort(byNumber)) rows.push({ kind: "ticket", id: ticket.id, feature, ticket });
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

/** A pass on its feature's head line */
export function passSummary(p: AutoPass): string {
  const n = merged(p);
  switch (p.status) {
    case "running":
      return c.cyan(`⟳ autopilot ${p.id} · ${n} of ${p.maxTickets} merged · until ${clock(p.deadline)}`);
    case "finished":
      return c.green(`✓ autopilot ${p.id} · finished · ${n} merged`) + c.gray(n > 0 ? " · take it over" : " · start anew");
    default:
      return c.orange(`⏸ autopilot ${p.id} · ${p.reason ?? p.status} · ${n} merged`);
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
  if (row.boxes) return c.gray("☐");
  const t = row.ticket;
  if (row.held) return c.cyan("◆");
  if (row.plan) return c.cyan(row.plan === "next" ? "›" : "·");
  if (t.state === "ready") return c.green("○");
  if (t.state === "blocked") return c.gray("⊘");
  return c.orange("◌");
}

/** What a run is doing or why it stopped, short enough for a line */
function runState(run: RunState, now: number): string {
  if (run.status !== "running") return statusLine(run, now);
  const node = run.currentNode ?? "–";
  if (run.currentType === "command") return c.yellow(`${spinner(now)} ${node}`);
  const line = statusLine(run, now);
  // a failed check the agent is fixing says so on the card: keep that
  if (line.includes("✗")) return line;
  return c.blue(`${spinner(now)} ${node}`) + c.gray(` · ${formatTokens(run.stats.tokens)} tok`);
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

function itemLine(row: Extract<ListRow, { kind: "ticket" | "run" }>, width: number, selected: boolean, now: number): string {
  const run = row.run;
  const narrow = width < 80;
  const tail = narrow ? 0 : 17;
  const stateWidth = Math.min(48, Math.max(14, Math.floor((width - 10 - tail) * 0.45)));
  const titleWidth = Math.max(8, width - 10 - tail - stateWidth - 2);
  const number = row.kind === "ticket" ? row.ticket.number : "";
  const title = row.kind === "ticket" ? row.ticket.title : row.run.title;
  const dim = row.kind === "ticket" && !run && (isDone(row.ticket) || row.held !== undefined || row.ticket.state === "blocked");
  const titleColor = selected ? (s: string) => c.bold(c.white(s)) : dim ? c.gray : c.white;
  const state = run ? (row.kind === "ticket" && row.delivered ? c.green(`✓ delivered · ${row.ticket.status}`) : runState(run, now)) : ticketState(row as Extract<ListRow, { kind: "ticket" }>);
  const left = `${selected ? c.bold(c.white("▶")) : " "}  ${mark(row)} ${c.gray(fit(number, 4))}`;
  const time = run ? elapsed(run, now) : "";
  const right = tail === 0 ? "" : ` ${c.gray(" ".repeat(Math.max(0, 7 - time.length)) + time)} ${c.darkGray(fit(run ? `#${run.id}` : "", 8))}`;
  return fit(`${left}${titleColor(fit(title, titleWidth))}  ${fit(state, stateWidth)}${right}`, width);
}

function rowLine(row: ListRow, width: number, selected: boolean, now: number): string {
  const sel = selected ? c.bold(c.white("▶")) : " ";
  switch (row.kind) {
    case "feature": {
      const waiting = (row.waiting > 0 ? c.orange(` · ${row.waiting} waiting`) : "") + (row.checked > 0 ? c.cyan(` · ${row.checked} checked`) : "");
      const head = `${sel}${c.gray(row.folded ? "▸" : "▾")} ${c.bold(c.white(row.feature))}  ${c.gray(`${row.open} open · ${row.done} done`)}${waiting}`;
      return row.pass ? spread(head, `${passSummary(row.pass)} `, width) : fit(head, width);
    }
    case "done":
      return spread(`${sel}  ${c.gray("✓")}      ${c.gray(`${row.count} done`)}`, c.darkGray(row.shown ? "t hide " : "t show "), width);
    case "runs":
      return fit(` ${c.gray("▾")} ${c.bold(c.white("runs without ticket"))}  ${c.gray(String(row.count))}`, width);
    default:
      return itemLine(row, width, selected, now);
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
      own.push("⏎ ticket");
      const t = row.ticket;
      if (!overChecked.length && t.state === "ready" && !row.held && !t.uncommitted && !isDone(t)) own.push("s start");
      if (row.checkable && ctx.hasAutopilot) own.push(`space ${row.checked ? "uncheck" : "check"}`);
      own.push(...overChecked);
    }
  } else if (row?.kind === "done") own.push(row.shown ? "t hide done" : "t show done", ...overChecked);
  else if (row?.kind === "run") own.push(...forRun(row.run), ...overChecked);
  const all = ["tab next for you", "n new ticket", "N new run", "/ search", "v board", ctx.daemon ? "q detach  Q stop" : "q quit"];
  return ` ${[...own, ...all].join("  ")}`;
}

// ---------------------------------------------------------------- View

export interface ListModel extends HeaderModel {
  rows: ListRow[];
  /** Index of the selected line, -1 for none */
  selected: number;
  now: number;
  keys: string;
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

export function renderList(model: ListModel, width: number, height: number): string[] {
  const out = renderHeader(model, width);
  const body = Math.max(1, height - out.length - 2);
  const [start, end] = rowWindow(model.rows.length, Math.max(0, model.selected), body);
  if (start > 0) out.push(fit(c.darkGray(`   ↑ ${start} more`), width));
  for (let i = start; i < end; i++) out.push(rowLine(model.rows[i]!, width, i === model.selected, model.now));
  if (end < model.rows.length) out.push(fit(c.darkGray(`   ↓ ${model.rows.length - end} more`), width));
  if (model.rows.length === 0) out.push(fit(c.darkGray(model.filter ? "   nothing matches the search" : "   no tickets (.scratch/*/issues/*.md) and no runs: n new ticket, N new run"), width));
  while (out.length < height - 2) out.push(" ".repeat(width));
  out.push(" ".repeat(width));
  out.push(fit(c.gray(model.keys), width));
  return out.slice(0, height);
}
