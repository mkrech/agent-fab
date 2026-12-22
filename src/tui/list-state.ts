// The list's state: its rows, selection, folds and checks, and the plan of a pass over a feature.

import { choiceBlocker } from "../board/auto.ts";
import { runForTicket } from "../board/backlog.ts";
import {
  type ListRow,
  buildRows,
  featureId,
  findRow,
  heldByPass,
  rowFeature,
  selectable,
  stepRow,
} from "../board/list-rows.ts";
import type { BoardHost } from "./host.ts";
import { planOf } from "./plan-view.ts";

export function passes(host: BoardHost) {
  return host.manager.autopilot?.passes() ?? [];
}

/** The feature of the selected line */
export function selectedFeature(host: BoardHost): string | undefined {
  return rowFeature(currentLine(host));
}

export function rows(host: BoardHost): ListRow[] {
  pruneChecks(host);
  return buildRows({
    tickets: host.backlog.all(),
    runs: host.manager.list(),
    passes: passes(host),
    allDone: host.allDone,
    filter: host.filter,
    folds: host.folds,
    checked: host.checks,
    pastRun: (path, run) => host.saved?.past(path, run),
  });
}

/** Drop checks a pass could no longer run: done, not ready, a run of their own, merged in a pass */
export function pruneChecks(host: BoardHost): void {
  if (host.checks.size === 0) return;
  const runs = host.manager.list();
  const held = heldByPass(passes(host));
  for (const id of host.checks) {
    const t = host.backlog.get(id);
    if (!t || choiceBlocker(t) || runForTicket(t, runs) || held.has(id)) host.checks.delete(id);
  }
}

/** space on a ticket's line: check it for a pass, or say why a pass could not run it */
export function toggleCheck(host: BoardHost, row: Extract<ListRow, { kind: "ticket" }>): void {
  const t = row.ticket;
  if (host.checks.delete(t.id)) return;
  if (!host.manager.autopilot) {
    host.notify("Checked tickets are for the autopilot, which runs in the repo's daemon; this board has none", "error");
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
    host.notify(why, "error");
    return;
  }
  host.checks.add(t.id);
  // blocked by a ticket that is neither done nor checked: the pass would skip it
  const missing = t.openBlockers.filter((n) => !host.checks.has(`${t.feature}/${n}`));
  if (missing.length > 0) host.notify(`Ticket ${t.number} waits for ${missing.join(", ")}: check ${missing.length > 1 ? "those" : "it"} too, or the pass skips ${t.number}`);
}

/**
 * Keep the list's selection on a line: the same line (a run selected elsewhere finds the line it
 * is on), else the line now at its position. Until a line was selected the first one is, without
 * holding on to it: runs show before the tickets are read, and the top should stay the top.
 */
export function syncListSelection(host: BoardHost, rows: readonly ListRow[]): number {
  let index = findRow(rows, host.selectedId);
  if (index === -1 && rows.length > 0) {
    index = Math.min(host.selectedId === undefined ? 0 : host.listIndex, rows.length - 1);
    if (!selectable(rows[index]!)) index = stepRow(rows, index, index === rows.length - 1 ? -1 : 1);
  }
  const row = rows[index];
  if (host.selectedId !== undefined) host.selectedId = row?.id;
  host.listIndex = Math.max(0, index);
  return row ? index : -1;
}

export function currentLine(host: BoardHost): ListRow | undefined {
  const list = rows(host);
  return list[syncListSelection(host, list)];
}

export function selectListRow(host: BoardHost, rows: readonly ListRow[], index: number): void {
  const row = rows[index];
  if (!row) return;
  host.selectedId = row.id;
  host.listIndex = index;
}

/** What a pass over the feature would run: over these tickets, or all that are ready */
export function plan(host: BoardHost, feature: string, checked: readonly string[]) {
  return planOf(host.backlog.all(), host.manager.list(), passes(host), feature, checked);
}

export function checksOf(host: BoardHost, feature: string): string[] {
  return [...host.checks].filter((id) => id.startsWith(`${feature}/`));
}

/** space: fold or unfold a feature; folding moves the selection to its head line */
export function toggleFold(host: BoardHost, feature: string, list: readonly ListRow[]): void {
  const head = list.find((r) => r.kind === "feature" && r.feature === feature);
  const folded = head?.kind === "feature" ? head.folded : false;
  host.folds.set(feature, !folded);
  if (!folded) host.selectedId = featureId(feature);
}

/** "autopilot <pass> · merged" for a ticket an open pass merged, for the ticket view */
export function heldLabel(host: BoardHost, ticketId: string): string | undefined {
  const pass = heldByPass(passes(host)).get(ticketId);
  return pass ? `autopilot ${pass} · merged, not taken over (A)` : undefined;
}
