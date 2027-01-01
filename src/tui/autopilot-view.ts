// The autopilot's overview (A): its passes, one line per ticket, and the keys to stop, resume,
// merge or discard one. The list shows an open pass on its feature's head line (list-view.ts).

import { type AutoAction, type AutoPass, type AutoStartOptions, emptyPass, formatPass, heldTickets } from "../board/auto.ts";
import { featureId } from "../board/list-rows.ts";
import { filesOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { AutopilotDialog, ConfirmDialog } from "./dialogs.ts";
import { openDetail } from "./detail-view.ts";
import { c, fit, spread } from "./draw.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import { passes, pruneChecks, selectedFeature } from "./list-state.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import type { View } from "./view-types.ts";

export { heldByPass } from "../board/list-rows.ts";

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

function merged(p: AutoPass): number {
  return p.tickets.filter((t) => t.result === "merged").length;
}

/** "07:05", whatever the locale */
export function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

/** A: the overview while a pass is open (or was), else start one */
export function openAutopilot(host: BoardHost): void {
  if (!host.manager.autopilot) {
    host.notify("The demo board has no autopilot: it only runs in the repo's daemon", "error");
    return;
  }
  if (passes(host).some((p) => !p.closed)) host.view = { kind: "autopilot", selected: 0, scroll: 0 };
  else startAutopilot(host);
}

/** The feature a new pass goes over: the selected one's, else the only one with ready tickets */
function autopilotFeature(host: BoardHost): string | undefined {
  const selected = selectedFeature(host);
  if (selected) return selected;
  const held = heldTickets(passes(host));
  const ready = [...new Set(host.backlog.all().filter((t) => t.state === "ready" && !t.uncommitted && !held.has(t.id)).map((t) => t.feature))];
  if (ready.length === 1) return ready[0];
  host.notify(
    ready.length === 0 ? "No ready ticket in the backlog for the autopilot" : `Ready tickets in ${ready.join(", ")}: select a line of the feature, then A`,
    "error",
  );
  return undefined;
}

/**
 * Show the plan of a pass over the feature (default: the selection's), start it on yes. With
 * tickets checked, over just those, which must be in one feature.
 */
export function startAutopilot(host: BoardHost, over?: string): void {
  const autopilot = host.manager.autopilot;
  if (!autopilot) {
    host.notify("The demo board has no autopilot: it only runs in the repo's daemon", "error");
    return;
  }
  pruneChecks(host);
  const checked = [...host.checks];
  const features = [...new Set(checked.map((id) => id.slice(0, id.lastIndexOf("/"))))];
  if (features.length > 1) {
    host.notify(`Checked tickets in ${features.join(", ")}: a pass goes over one feature; uncheck the others (esc clears all)`, "error");
    return;
  }
  const feature = features[0] ?? over ?? autopilotFeature(host);
  if (!feature) return;
  const options: AutoStartOptions = checked.length > 0 ? { tickets: checked } : {};
  void host.attempt(async () => {
    const plan = await autopilot.preview(feature, options);
    if (plan.order.length === 0) {
      const why = plan.skipped.map((s) => `${s.number} ${s.reason}`).join("; ");
      host.notify(`Nothing for the autopilot in ${feature}: no ready ticket${why ? ` (${why})` : ""}`, "error");
      return;
    }
    host.dialog = new AutopilotDialog(
      plan,
      () => {
        host.dialog = undefined;
        void host.attempt(async () => {
          const pass = await autopilot.start(feature, options);
          for (const id of checked) host.checks.delete(id);
          // the list shows the pass on its feature's head line
          host.selectedId = featureId(feature);
          if (host.view.kind === "autopilot") host.view = { kind: "autopilot", selected: 0, scroll: 0 };
          host.notify(`Autopilot pass ${pass.id} over ${feature} started on ${pass.branch}`);
        });
      },
      () => {
        host.dialog = undefined;
      },
    );
    host.tui.requestRender();
  });
}

export function handleAutopilotInput(host: BoardHost, data: string, view: Extract<View, { kind: "autopilot" }>): void {
  if (matchesKey(data, "escape") || data === "q" || data === "A") {
    host.view = { kind: "board" };
    return;
  }
  const list = passes(host);
  const pass = list[view.selected];
  const run = pass?.current && !pass.closed ? host.manager.get(pass.current)?.state : undefined;
  const page = Math.max(1, host.terminal.rows - 4);
  const step = scrollKey(data);
  if (matchesKey(data, "left") || data === "h") view.selected = Math.max(0, view.selected - 1);
  else if (matchesKey(data, "right") || data === "l") view.selected = Math.min(list.length - 1, view.selected + 1);
  else if (matchesKey(data, "up") || data === "k") view.scroll = Math.max(0, view.scroll - 1);
  else if (matchesKey(data, "down") || data === "j") view.scroll += 1;
  else if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, page));
  else if (matchesKey(data, "enter") && run) openDetail(host, run.id);
  // offered only without an open pass; otherwise the daemon says which one is open and what to do
  else if (data === "s") startAutopilot(host);
  else if (pass) passKey(host, data, pass, run);
}

/** x, r, m, p, d on a pass (overview, or its feature's line in the list); true if the key is one of them */
export function passKey(host: BoardHost, data: string, pass: AutoPass, run: RunState | undefined): boolean {
  const can = passKeys(pass, run !== undefined);
  if (data === "x" && can.stop) confirmPass(host, pass, "stop");
  else if (data === "r" && can.resume) confirmPass(host, pass, "resume");
  // merged nothing: there is nothing to merge or deliver (the footer offers only d)
  else if ((data === "m" || data === "p") && (can.takeOver || can.runFirst) && emptyPass(pass)) {
    host.notify(`Pass ${pass.id} merged no ticket: nothing to take over; d discards it, s starts a new one`, "error");
  } else if (data === "m" && can.takeOver) confirmPass(host, pass, "merge");
  else if (data === "p" && can.takeOver) confirmPass(host, pass, "deliver");
  // its run is still there: d discards both, after saying so
  else if (data === "d" && (can.takeOver || can.runFirst)) confirmPass(host, pass, "discard", run);
  else if ((data === "m" || data === "p") && can.runFirst && run) {
    host.notify(`Run ${run.id} of the pass is still there (${run.status}): merge or discard it first (⏎ opens it); then m or p here`, "error");
  } else return ["x", "r", "m", "p", "d"].includes(data);
  return true;
}

/** Confirm and do a pass action; discard with `run` (the pass's run, still there) discards that run first */
function confirmPass(host: BoardHost, pass: AutoPass, action: AutoAction, run?: RunState): void {
  const autopilot = host.manager.autopilot;
  if (!autopilot) return;
  if (run && (run.status === "running" || run.status === "waiting")) {
    host.notify(`Run ${run.id} of the pass is still active: cancel it with x first`, "error");
    return;
  }
  const merged = pass.tickets.filter((t) => t.result === "merged").length;
  const alsoRun = action === "discard" && run ? `Run ${run.id} (${run.title}, ${run.status}) goes too: its ${filesOf(run)} and branch ${run.branch} are deleted. ` : "";
  const what: Record<typeof action, [string, string, string]> = {
    stop: ["Stop autopilot", `Stop pass ${pass.id} over ${pass.feature}? Its active run is cancelled and stays on the board; r resumes the pass later.`, "stopped"],
    resume: ["Resume autopilot", `Resume pass ${pass.id} over ${pass.feature}${pass.reason ? ` (${pass.reason})` : ""}?`, "resumed"],
    merge: [
      "Merge autopilot branch",
      `Merge ${pass.branch} (${merged} ticket(s)) into ${pass.from} (--no-ff) and delete it?`,
      `merged into ${pass.from}`,
    ],
    deliver: [
      "Deliver as PR",
      `Push ${pass.branch} (${merged} ticket(s)) and open a pull/merge request into ${pass.from}, listing its tickets? The local branch is deleted then; merge the request on the forge.`,
      "delivered",
    ],
    discard: ["Discard autopilot branch", `${alsoRun}Delete ${pass.branch} with its ${merged} merged ticket(s), without merging? The tickets stay open.`, "discarded"],
  };
  const [title, message, done] = what[action];
  host.dialog = new ConfirmDialog(
    title,
    message,
    () => {
      host.dialog = undefined;
      if (action === "deliver") host.notify(`Pass ${pass.id}: pushing ${pass.branch} and opening the request …`);
      void host.attempt(async () => {
        if (alsoRun && run) await host.manager.discard(run.id);
        const after = await autopilot.act(action, pass.id);
        // taken over: its tickets are no longer held; read them now (resolved after a merge,
        // open again after a discard) instead of showing them as open for up to two seconds
        if (action !== "stop" && action !== "resume") await host.backlog.refresh().catch(() => undefined);
        host.notify(`Pass ${pass.id} ${done}${after.prUrl && action === "deliver" ? ` as ${after.prUrl}` : ""}`);
      });
    },
    () => {
      host.dialog = undefined;
    },
    action === "discard",
  );
}
