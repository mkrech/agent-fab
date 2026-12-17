// What an autopilot pass would run, worked out on the board so that it follows every check: as one
// line above the keys, and beside the list. Before a start the daemon's own plan is asked for
// (AutopilotDialog).

import { type AutoPass, DEFAULT_MAX_TICKETS, heldTickets, planPass, someNumbers } from "../board/auto.ts";
import type { Ticket } from "../board/backlog.ts";
import type { RunState } from "../engine/types.ts";
import { c, fit, sanitize, wrapText } from "./draw.ts";

export interface Plan {
  order: Ticket[];
  skipped: { ticket: Ticket; reason: string }[];
  /** Ready, but over the limit of a pass */
  beyond: Ticket[];
  /** Over the checked tickets alone */
  chosen: boolean;
}

export function planOf(tickets: readonly Ticket[], runs: readonly RunState[], passes: readonly AutoPass[], feature: string, checked: readonly string[]): Plan {
  const only = checked.length > 0 ? new Set(checked) : undefined;
  const { order, skipped } = planPass(tickets, feature, runs, Number.POSITIVE_INFINITY, heldTickets(passes), [], only);
  const max = only ? order.length : DEFAULT_MAX_TICKETS;
  return { order: order.slice(0, max), skipped, beyond: order.slice(max), chosen: only !== undefined };
}

export function planLine({ order, skipped }: Plan): string {
  const runs = order.length > 0 ? c.white(order.map((t) => t.number).join(" → ")) : c.orange("nothing");
  return `${c.cyan("autopilot would run")} ${runs}${skipped.length > 0 ? c.orange(`   not ${skipped.map((s) => `${s.ticket.number} (${sanitize(s.reason)})`).join(", ")}`) : ""}`;
}

export function planLines({ order, skipped, beyond, chosen }: Plan, width: number): string[] {
  const n = order.length;
  const out = [
    ` ${c.bold(c.cyan(n === 0 ? "The autopilot has nothing to run" : `The autopilot would run ${n} ticket${n === 1 ? "" : "s"}, one after another`))}`,
    c.gray(chosen ? " only the checked ones" : " every ready one of the feature; space checks single ones"),
    "",
    ...order.map((t, i) => ` ${c.cyan(String(i + 1).padStart(3))}  ${c.gray(t.number)}  ${c.white(sanitize(t.title))}`),
  ];
  if (skipped.length > 0) out.push("", c.orange(" Not run"), ...skipped.flatMap((s) => wrapText(`${s.ticket.number}  ${sanitize(s.reason)}`, width - 6).map((l) => c.gray(`      ${l}`))));
  if (beyond.length > 0) out.push("", c.orange(` Over the limit of ${order.length}: ${someNumbers(beyond.map((t) => t.number))}`));
  return out.map((l) => fit(l, width));
}
