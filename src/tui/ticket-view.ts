// Ticket view: one backlog ticket as Markdown, with its state and blockers on top.

import { DONE_STATUSES, isDone, ticketStartBlocker, type Ticket } from "../board/backlog.ts";
import { heldTickets, plannedTickets } from "../board/auto.ts";
import { isTicketWorkflow, workflowOf } from "../board/ticket-workflow.ts";
import type { RunState } from "../engine/types.ts";
import { StartTicketDialog } from "./dialogs.ts";
import { c, fit, spread, wrapText } from "./draw.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import { passes } from "./list-state.ts";
import { renderMarkdown } from "./markdown.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import type { View } from "./view-types.ts";

/**
 * The ticket's state in one line: done, its run, merged in an autopilot pass not taken over yet
 * (`held`: the label, e.g. "autopilot 54ca27 · merged"), blocked, ready or waiting.
 */
function ticketStatusLine(t: Ticket, run?: RunState, held?: string): string {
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

export function renderTicket(
  ticket: Ticket,
  all: readonly Ticket[],
  view: { scroll: number },
  width: number,
  height: number,
  run?: RunState,
  held?: string,
): string[] {
  const out: string[] = [];
  out.push(spread(` ${c.gray("← Board")}   ${c.cyan(ticket.feature)} ${c.darkGray("·")} ${c.bold(c.white(`${ticket.number}: ${ticket.title}`))}`, c.gray(`${ticket.path} `), width));

  const facts: string[] = [ticketStatusLine(ticket, run, held)];
  if (ticket.blockedBy.length > 0) {
    const blockers = ticket.blockedBy.map((n) => {
      const other = all.find((t) => t.feature === ticket.feature && t.number === n);
      const done = other !== undefined && DONE_STATUSES.has(other.status);
      const label = other ? `${n} ${other.title}` : n;
      return done ? c.green(`✓ ${label}`) : c.orange(`◌ ${label}`);
    });
    facts.push(`${c.gray("blocked by")} ${blockers.join(c.darkGray(", "))}`);
  }
  if (ticket.criteria.total > 0) facts.push(c.gray(`criteria ${ticket.criteria.done}/${ticket.criteria.total}`));
  if (ticket.workflow) facts.push(c.gray(`workflow ${ticket.workflow}`));
  if (ticket.uncommitted) facts.push(c.orange("not committed: runs see only committed files"));
  for (const w of ticket.warnings) facts.push(c.orange(`⚠ ${w}`));
  out.push(fit(` ${facts.join(c.darkGray("  ·  "))}`, width));
  out.push(c.darkGray("─".repeat(width)));

  const body = Math.max(1, height - out.length - 1);
  const lines = ticket.text.trim() ? renderMarkdown(ticket.text, width - 2) : wrapText(c.gray("(empty file)"), width - 2);
  view.scroll = Math.max(0, Math.min(view.scroll, lines.length - body));
  for (const line of lines.slice(view.scroll, view.scroll + body)) out.push(fit(` ${line}`, width));
  while (out.length < height - 1) out.push("");
  const pos = lines.length > body ? c.darkGray(`${view.scroll + 1}-${Math.min(lines.length, view.scroll + body)}/${lines.length} `) : "";
  const start = ticket.state === "ready" && !run && !held && !ticket.uncommitted ? "  s start run" : "";
  out.push(spread(c.gray(` ↑↓ space/b ${SCROLL_HINT} scroll  g/G top/bottom${start}  esc back`), pos, width));
  return out.map((l) => fit(l, width));
}

/** s on a ticket: the start dialog with its workflow, the ticket's title and path filled in */
export function startTicket(host: BoardHost, ticket: Ticket | undefined): void {
  if (!ticket) return;
  const runs = host.manager.list();
  const held = heldTickets(passes(host));
  const refusal = ticketStartBlocker(ticket, runs, new Map([...held, ...plannedTickets(passes(host), host.backlog.all(), runs, held)]));
  if (refusal) {
    host.notify(refusal, "error");
    return;
  }
  let workflow: string;
  try {
    workflow = workflowOf(ticket, host.manager.listWorkflows()).path;
  } catch (err) {
    host.notify(`Ticket ${ticket.number}: ${(err as Error).message}`, "error");
    return;
  }
  openStart(host, { workflow, inputs: { task: `${ticket.number}: ${ticket.title}`, ticket: ticket.path } });
}

function openStart(host: BoardHost, prefill: { workflow: string; inputs: Record<string, string> }): void {
  const workflows = host.manager.listWorkflows().filter(isTicketWorkflow);
  const dialog: StartTicketDialog = new StartTicketDialog(
    workflows,
    (req) => {
      void (async () => {
        try {
          const state = await host.manager.createRun(req.workflowPath, req.title, req.inputs);
          host.dialog = undefined;
          host.selectedId = state.id;
          host.notify(`Run ${state.id} started: ${state.title}`);
        } catch (err) {
          dialog.setError((err as Error).message);
        }
        host.tui.requestRender();
      })();
    },
    () => {
      host.dialog = undefined;
    },
    prefill,
  );
  host.dialog = dialog;
}

export function handleTicketInput(host: BoardHost, data: string, view: Extract<View, { kind: "ticket" }>): void {
  if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
    host.view = view.back ?? { kind: "board" };
    if (!view.back) host.selectedId = view.ticketId;
    return;
  }
  if (data === "s") {
    startTicket(host, host.backlog.get(view.ticketId));
    return;
  }
  const page = Math.max(1, host.terminal.rows - 4);
  const step = scrollKey(data);
  if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
  else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
  else if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, page));
  else if (data === " ") view.scroll += page;
  else if (data === "b") view.scroll = Math.max(0, view.scroll - page);
  else if (matchesKey(data, "home") || data === "g") view.scroll = 0;
  else if (matchesKey(data, "end") || data === "G") view.scroll = Number.MAX_SAFE_INTEGER;
}
