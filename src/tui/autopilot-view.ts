// The autopilot on the board: a note in the header and a card on top of the backlog while a pass
// is open, and the overview (A) with its passes, one line per ticket, and the keys to stop, resume,
// merge or discard one.

import { type AutoPass, emptyPass, formatPass } from "../board/auto.ts";
import { type Ticket, isDone } from "../board/backlog.ts";
import { box, c, fit, spread } from "./draw.ts";
import { SCROLL_HINT } from "./scroll.ts";

/**
 * What can be done with a pass now, as keys of the overview. `onBoard`: its current run is still
 * on the board, which blocks taking the pass over until that run is discarded.
 */
export function passKeys(p: AutoPass | undefined, onBoard: boolean): { stop: boolean; resume: boolean; takeOver: boolean; runFirst: boolean } {
  const open = p !== undefined && !p.closed;
  const settled = open && p.status !== "running";
  return {
    stop: open && p.status === "running",
    resume: open && (p.status === "halted" || p.status === "stopped" || p.status === "interrupted"),
    takeOver: settled && !onBoard,
    runFirst: settled && onBoard,
  };
}

/**
 * The tickets merged in an open pass, and the pass: done on its branch, still open in the checkout
 * until the pass is taken over (A). The board shows them below a line of their own.
 */
export function heldByPass(passes: readonly AutoPass[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of passes) {
    if (p.closed) continue;
    for (const t of p.tickets) if (t.result === "merged") out.set(t.id, p.id);
  }
  return out;
}

/**
 * The backlog column in board order with the held tickets (ticket id → pass) moved out of the open
 * ones: open, then each pass's held tickets in the order the pass merged them, then done.
 */
export function orderBacklog(tickets: readonly Ticket[], held: ReadonlyMap<string, string>): Ticket[] {
  if (held.size === 0) return [...tickets];
  const open = tickets.filter((t) => !isDone(t) && !held.has(t.id));
  const done = tickets.filter((t) => isDone(t));
  const heldOnes = [...held.keys()].map((id) => tickets.find((t) => t.id === id && !isDone(t))).filter((t): t is Ticket => t !== undefined);
  return [...open, ...heldOnes, ...done];
}

function merged(p: AutoPass): number {
  return p.tickets.filter((t) => t.result === "merged").length;
}

/** The header note: the open pass and what it waits for; "" when none is open */
/** The open pass the board shows: the running one, else the first one not taken over */
export function openPass(passes: readonly AutoPass[]): AutoPass | undefined {
  const open = passes.filter((p) => !p.closed);
  return open.find((x) => x.status === "running") ?? open[0];
}

export const PASS_CARD_HEIGHT = 6;

/** "07:05": short enough for a narrow card, whatever the locale */
export function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * The card on top of the backlog while a pass is open: what it did, why it ended, and A to watch
 * it or take it over (only one pass is open at a time, and a new one waits for it, unless it merged
 * nothing: then the new one discards it).
 */
export function renderPassCard(p: AutoPass, width: number): string[] {
  const inner = width - 2;
  const n = merged(p);
  const state =
    p.status === "running"
      ? c.cyan(`⟳ running · ${n} merged`) + (p.current ? c.gray(` · #${p.current}`) : "")
      : p.status === "finished"
        ? c.green(`✓ finished · ${n} merged`)
        : c.orange(`⏸ ${p.status} · ${n} merged`);
  const why =
    p.reason ?? (p.status === "running" ? `at most ${p.maxTickets} · until ${clock(p.deadline)}` : "");
  const next = emptyPass(p) ? "start anew" : "take over";
  const does = p.status === "running" ? "watch" : p.status === "finished" ? next : `resume or ${next}`;
  const key = inner < 26 ? c.gray(`A ${does}`) : `${c.gray("[")}${c.white("A")}${c.gray("]")}${c.gray(` ${does}`)}`;
  const lines = [fit(c.cyan(`◆ autopilot ${p.feature}`) + c.darkGray(` · ${p.id}`), inner), fit(state, inner), c.gray(fit(why, inner)), spread("", key, inner)];
  return box(lines, width, { border: c.cyan }, PASS_CARD_HEIGHT);
}

export function autopilotBadge(passes: readonly AutoPass[]): string {
  const open = passes.filter((p) => !p.closed);
  const p = openPass(passes);
  if (!p) return "";
  const more = open.length > 1 ? c.gray(` +${open.length - 1}`) : "";
  const head = `autopilot ${p.feature} · ${merged(p)} merged`;
  switch (p.status) {
    case "running":
      return `${c.cyan(`⟳ ${head}`)}${p.current ? c.gray(` · #${p.current}`) : ""}${more}${c.gray("  A ")}`;
    case "finished":
      return `${c.green(`✓ ${head} · take it over`)}${more}${c.gray("  A ")}`;
    default:
      return `${c.orange(`⏸ ${head} · ${p.status}`)}${more}${c.gray("  A ")}`;
  }
}

const STATUS_COLOR: Record<AutoPass["status"], (s: string) => string> = {
  running: c.cyan,
  finished: c.green,
  halted: c.orange,
  stopped: c.orange,
  interrupted: c.orange,
};

/** The overview: every pass worth showing, the selected one marked; keys for the selected one */
export function renderAutopilot(
  passes: readonly AutoPass[],
  view: { selected: number; scroll: number },
  width: number,
  height: number,
  onBoard: (runId: string) => boolean,
): string[] {
  const out: string[] = [];
  view.selected = Math.max(0, Math.min(view.selected, passes.length - 1));
  const sel = passes[view.selected];
  out.push(spread(` ${c.gray("← Board")}   ${c.bold(c.white("Autopilot"))}`, c.gray(passes.length > 1 ? `pass ${view.selected + 1}/${passes.length} ` : ""), width));
  out.push(c.darkGray("─".repeat(width)));

  const lines: string[] = [];
  if (passes.length === 0) lines.push(c.gray("No pass yet. s starts one over the feature of the selected ticket (or the only feature with ready tickets)."));
  for (const [i, p] of passes.entries()) {
    const [head, ...rest] = formatPass(p);
    const color = p.closed ? c.gray : STATUS_COLOR[p.status];
    const mark = i === view.selected && passes.length > 1 ? c.bold(c.white("▶")) : " ";
    lines.push(`${mark}${color(head!.slice(1))}`);
    for (const line of rest) {
      const ticket = line.match(/^ {4}(\S+ .*): (merged|running as #\S+|failed.*|skipped.*)$/);
      if (!ticket) lines.push(c.gray(line));
      else {
        const what = ticket[2]!;
        const colorOf = what === "merged" ? c.green : what.startsWith("running") ? c.cyan : what.startsWith("failed") ? c.red : c.darkGray;
        lines.push(`    ${c.white(ticket[1]!)}${c.darkGray(": ")}${colorOf(what)}`);
      }
    }
    if (!p.closed && p.status !== "running" && merged(p) > 0) lines.push(c.gray(`    to look first: git log ${p.from}..${p.branch}`));
    lines.push("");
  }

  const body = Math.max(1, height - out.length - 1);
  view.scroll = Math.max(0, Math.min(view.scroll, lines.length - body));
  for (const line of lines.slice(view.scroll, view.scroll + body)) out.push(fit(` ${line}`, width));
  while (out.length < height - 1) out.push("");

  const current = sel?.current && !sel.closed && onBoard(sel.current) ? sel.current : undefined;
  const can = passKeys(sel, current !== undefined);
  const keys = [
    passes.length > 1 ? "←→ pass" : "",
    lines.length > body ? `↑↓ ${SCROLL_HINT} scroll` : "",
    current ? "⏎ run" : "",
    can.stop ? "x stop" : "",
    can.resume ? "r resume" : "",
    can.takeOver ? (sel && merged(sel) === 0 ? "d discard" : "m merge  p PR  d discard") : "",
    // its run is still there: d discards both (the dialog says so); m and p wait for the run
    can.runFirst ? `d discard pass and #${current}` : "",
    // one open pass at a time: a new one only once this one is taken over or discarded, or if it
    // merged nothing and its run is off the board (the new one discards it then)
    passes.some((p) => !p.closed && (!emptyPass(p) || (p.current !== undefined && onBoard(p.current)))) ? "" : "s new pass",
    "esc back",
  ].filter(Boolean);
  out.push(fit(c.gray(` ${keys.join("  ")}`), width));
  return out.map((l) => fit(l, width));
}
