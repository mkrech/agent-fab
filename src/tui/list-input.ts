// The list view's keys and actions: selection, folds, checks, filter, starting a ticket or a pass,
// and the board's global keys.

import { DEFAULT_FEATURE, createTicket, parseBlockers, splitList, ticketFeatures } from "../board/new-ticket.ts";
import { type ListRow, nextWanting, rowFeature, rowRun, stepRow } from "../board/list-rows.ts";
import type { Ticket } from "../board/backlog.ts";
import type { RunState } from "../engine/types.ts";
import { openAutopilot, passKey, startAutopilot } from "./autopilot-view.ts";
import { NewTicketDialog } from "./dialogs.ts";
import { openDetail, openPast } from "./detail-view.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import {
  passes,
  plan,
  rows,
  selectedFeature,
  selectListRow,
  syncListSelection,
  toggleCheck,
  toggleFold,
} from "./list-state.ts";
import { confirmQuit, confirmStop } from "./run-actions.ts";
import { handleCommonRunKeys } from "./run-keys.ts";
import { graphemes } from "./terminal-text.ts";
import { startTicket } from "./ticket-view.ts";
import { SPLIT_MIN_WIDTH } from "./view-types.ts";
import { openSavedLog, openWatch } from "./watch-view.ts";

export function handleBoardInput(host: BoardHost, data: string): void {
  if (host.filterActive) {
    handleFilterInput(host, data);
    return;
  }
  handleListInput(host, data);
}

/** Keys that work on every line; true if handled */
function handleGlobalKey(host: BoardHost, data: string): boolean {
  if (data === "n") openNewTicket(host);
  else if (data === "t") host.allDone = !host.allDone;
  else if (data === "c") void recheckModels(host);
  else if (data === "A") openAutopilot(host);
  else if (data === "v") toggleSplit(host);
  else if (data === "/") host.filterActive = true;
  else if (matchesKey(data, "escape")) host.filter = "";
  else if (data === "q") confirmQuit(host);
  else if (data === "Q" && host.onStop) confirmStop(host, host.onStop);
  else return false;
  return true;
}

function handleListInput(host: BoardHost, data: string): void {
  const list = rows(host);
  const index = syncListSelection(host, list);
  const row = list[index];
  if (matchesKey(data, "up") || data === "k") selectListRow(host, list, stepRow(list, index, -1));
  else if (matchesKey(data, "down") || data === "j") selectListRow(host, list, stepRow(list, index, 1));
  else if (matchesKey(data, "tab")) selectListRow(host, list, nextWanting(list, index));
  else if (data === " " && row?.kind === "ticket") toggleCheck(host, row);
  else if (data === " " && rowFeature(row)) toggleFold(host, rowFeature(row)!, list);
  // checked tickets: s (or A without an open pass) starts the autopilot over them, esc clears them
  else if (host.checks.size > 0 && data === "s") startAutopilot(host);
  else if (host.checks.size > 0 && matchesKey(data, "escape")) host.checks.clear();
  else if (row?.kind === "feature" && handleFeatureKey(host, data, row)) return;
  else if (row?.kind === "done" && matchesKey(data, "enter")) host.allDone = !host.allDone;
  else if (row?.kind === "ticket" && !row.run && row.past && matchesKey(data, "enter")) openPast(host, row.past.id, row.ticket.id);
  else if (row?.kind === "ticket" && !row.run && matchesKey(data, "enter")) openTicket(host, row.ticket);
  else if (row?.kind === "ticket" && data === "i") openTicket(host, row.ticket);
  else if (row?.kind === "ticket" && !row.run && data === "w") {
    if (row.past) openSavedLog(host, row.past.id, undefined, row.ticket.id);
    else host.notify(`Ticket ${row.ticket.number} has no saved log`);
  }
  else if (row?.kind === "ticket" && !row.run && data === "s") startTicket(host, row.ticket);
  else if (matchesKey(data, "enter")) openRun(host, rowRun(row));
  else if (data === "o") openDetail(host, rowRun(row)?.id);
  else if (data === "*" && rowFeature(row)) checkAll(host, rowFeature(row)!);
  else if (matchesKey(data, "pageDown") || matchesKey(data, "pageUp")) selectPage(host, list, index, matchesKey(data, "pageUp") ? -1 : 1);
  else if (handleGlobalKey(host, data)) return;
  else handleCommonRunKeys(host, data, rowRun(row)?.id);
}

function openTicket(host: BoardHost, ticket: Ticket | undefined): void {
  if (!ticket) return;
  host.view = { kind: "ticket", ticketId: ticket.id, scroll: 0 };
}

/**
 * n: a new backlog ticket. Feature: the selected ticket's, else the most recently changed ticket
 * folder, else "backlog". ctrl+s in the dialog also starts it right away.
 */
function openNewTicket(host: BoardHost): void {
  const features = ticketFeatures(host.manager.repo);
  const feature = selectedFeature(host) ?? features[0] ?? DEFAULT_FEATURE;
  const dialog: NewTicketDialog = new NewTicketDialog(
    features,
    feature,
    (req) => {
      void (async () => {
        try {
          const created = await createTicket(
            host.manager.repo,
            { feature: req.feature, title: req.title, what: req.what, criteria: splitList(req.criteria), blockedBy: parseBlockers(req.blockedBy) },
            { noGit: host.demo },
          );
          await host.backlog.refresh();
          host.dialog = undefined;
          host.view = { kind: "board" };
          // also if its feature was folded by hand: the keys act on the selected line
          host.folds.set(created.id.slice(0, created.id.lastIndexOf("/")), false);
          host.selectedId = created.id;
          const ticket = host.backlog.get(created.id);
          if (!created.committed) {
            host.notify(`Ticket ${created.id} created, not committed: ${created.notCommittedReason}`, "error");
          } else if (req.start && ticket) {
            startTicket(host, ticket);
          } else {
            host.notify(`Ticket ${created.id} created and committed: ${created.path}`);
          }
        } catch (err) {
          dialog.setError((err as Error).message);
        }
        host.tui.requestRender();
      })();
    },
    () => {
      host.dialog = undefined;
    },
  );
  host.dialog = dialog;
}

/** c: check the models again (after renewing a login, without restarting the board) */
async function recheckModels(host: BoardHost): Promise<void> {
  host.notify("Checking the models …");
  const result = await host.manager.checkAllModels();
  if (result.state === "failed") host.notify(`Model not reachable: ${result.failures.map((f) => `${f.model}: ${f.error}`).join("; ")}`, "error");
  else host.notify(`Models ok: ${result.state === "ok" ? result.models.join(", ") || "none" : ""}`);
}

/** ⏎ on a run: the live log of one that runs, else the stages it went through (also o) */
function openRun(host: BoardHost, run: RunState | undefined): void {
  if (run?.status === "running") openWatch(host, run.id);
  else openDetail(host, run?.id);
}

function selectPage(host: BoardHost, list: readonly ListRow[], index: number, direction: 1 | -1): void {
  // the header and the lines below the list
  let at = index;
  for (let n = Math.max(1, host.terminal.rows - 10); n > 0; n--) at = stepRow(list, at, direction);
  selectListRow(host, list, at);
}

function toggleSplit(host: BoardHost): void {
  if (!host.split && host.terminal.columns < SPLIT_MIN_WIDTH) {
    host.notify(`List and details side by side need ${SPLIT_MIN_WIDTH} columns, this window has ${host.terminal.columns}: ⏎ opens the details`, "error");
    return;
  }
  host.split = !host.split;
}

/** *: check every ticket of the feature a pass could run, or none of them */
function checkAll(host: BoardHost, feature: string): void {
  if (!host.manager.autopilot) {
    host.notify("Checked tickets are for the autopilot, which runs in the repo's daemon; this board has none", "error");
    return;
  }
  // also those over the limit of a pass: it has none over checked tickets
  const { order, beyond } = plan(host, feature, []);
  const ids = [...order, ...beyond].map((t) => t.id);
  const all = ids.length > 0 && ids.length === host.checks.size && ids.every((id) => host.checks.has(id));
  host.checks.clear();
  if (ids.length === 0) host.notify(`No ticket of ${feature} is ready`, "error");
  else if (!all) for (const id of ids) host.checks.add(id);
}

/** Keys on a feature's head line: its autopilot pass, or a new one over the feature; true if handled */
function handleFeatureKey(host: BoardHost, data: string, row: Extract<ListRow, { kind: "feature" }>): boolean {
  const pass = row.pass;
  if (matchesKey(data, "enter")) {
    if (pass) {
      const at = passes(host).findIndex((p) => p.id === pass.id);
      host.view = { kind: "autopilot", selected: Math.max(0, at), scroll: 0 };
    } else toggleFold(host, row.feature, rows(host));
    return true;
  }
  if (data === "s") {
    startAutopilot(host, row.feature);
    return true;
  }
  if (!pass) return false;
  const run = pass.current ? host.manager.get(pass.current)?.state : undefined;
  return passKey(host, data, pass, run);
}

/** Typing the search (/): esc clears it, enter keeps it */
function handleFilterInput(host: BoardHost, data: string): void {
  if (matchesKey(data, "escape")) {
    host.filterActive = false;
    host.filter = "";
  } else if (matchesKey(data, "enter")) {
    host.filterActive = false;
  } else if (matchesKey(data, "backspace")) {
    host.filter = graphemes(host.filter).slice(0, -1).join("");
  } else if (graphemes(data).length === 1 && data >= " ") {
    host.filter += data;
  }
}
