// The autopilot on the board: a note in the header while a pass is open, and the overview (A)
// with its passes, one line per ticket, and the keys to stop, resume, merge or discard one.

import { type AutoPass, formatPass } from "../board/auto.ts";
import { type Ticket, isDone } from "../board/backlog.ts";
import { c, fit, spread } from "./draw.ts";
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
export function autopilotBadge(passes: readonly AutoPass[]): string {
  const open = passes.filter((p) => !p.closed);
  const p = open.find((x) => x.status === "running") ?? open[0];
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
    current ? (can.runFirst ? "⏎ run (d there discards it, then m/p/d here)" : "⏎ run") : "",
    can.stop ? "x stop" : "",
    can.resume ? "r resume" : "",
    can.takeOver ? "m merge  p PR  d discard" : "",
    // one open pass at a time: a new one only once this one is taken over or discarded
    passes.some((p) => !p.closed) ? "" : "s new pass",
    "esc back",
  ].filter(Boolean);
  out.push(fit(c.gray(` ${keys.join("  ")}`), width));
  return out.map((l) => fit(l, width));
}
