// Watch: what is around the live log of a run, which the screen draws (src/ui/log-pane.ts): its
// title and state above, the steer input and the keys below.

import type { RunState } from "../engine/types.ts";
import { statusLine } from "./run-status.ts";
import { c, fit, spread } from "./draw.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import { confirmAbort } from "./run-actions.ts";
import { scrollKey, scrollLines } from "./scroll.ts";
import type { View } from "./view-types.ts";

export interface WatchModel {
  run: RunState;
  /** Lines of the log below the last one in sight; 0 = follows the end */
  below: number;
  inputLine: string;
  mode: "steer" | "followUp";
  canSteer: boolean;
  now: number;
  /** A saved log of a finished run: same look and scroll keys, but no field for messages */
  readOnly?: boolean;
  /** What became of a finished run, e.g. "merged into main"; replaces the live status */
  past?: string;
}

/** Lines above and below the log */
export const WATCH_TOP = 2;
export const WATCH_BOTTOM = 3;
/** Lines below a saved log: the rule and the keys, without the steer field */
export const SAVED_LOG_BOTTOM = 2;

export function renderWatch(model: WatchModel, width: number, height: number): string[] {
  const { run } = model;
  const readOnly = model.readOnly === true;
  const bottom = readOnly ? SAVED_LOG_BOTTOM : WATCH_BOTTOM;
  const out: string[] = [];
  const status = model.past ? c.green(`✓ ${model.past}`) : statusLine(run, model.now);
  out.push(spread(` ${c.gray("←")} ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.white(run.title)} ${c.darkGray("·")} ${c.magenta(run.currentNode ?? "")}`, status + " ", width));
  out.push(c.darkGray("─".repeat(width)));

  while (out.length < height - bottom) out.push("");

  out.push(c.darkGray("─".repeat(width)));
  if (!readOnly) {
    const label = model.mode === "steer" ? "steer ›" : "follow-up ›";
    if (model.canSteer) {
      out.push(fit(` ${c.magenta(label)} ${model.inputLine}`, width));
    } else {
      out.push(fit(c.gray(" (steering is only possible during agent and prompt stages)"), width));
    }
  }
  const scrollInfo = model.below > 0 ? c.orange(` ↑${model.below} lines – End follows the end again `) : "";
  const keys = readOnly
    ? " ↑↓ ⇧↑↓ PgUp/PgDn scroll  esc back"
    : " ⏎ send  tab steer/follow-up  ↑↓ ⇧↑↓ PgUp/PgDn scroll  ctrl+x abort  esc back";
  out.push(spread(c.gray(keys), scrollInfo, width));
  return out.slice(0, height).map((l) => fit(l, width));
}

export function openWatch(host: BoardHost, runId: string | undefined): void {
  if (!runId || !host.manager.get(runId)) return;
  host.view = { kind: "watch", runId, mode: "steer" };
  host.steerInput.setValue("");
}

/** w on a merged/done ticket or its saved run: the log file next to its run file, read-only */
export function openSavedLog(
  host: BoardHost,
  runId: string | undefined,
  back?: Extract<View, { kind: "detail" }>,
  ticketId?: string,
): void {
  if (!runId) return;
  const run = host.saved?.read(runId) ?? back?.past?.run;
  if (!run) {
    host.notify(`The saved run ${runId} can no longer be read (.board/runs/${runId}.json)`, "error");
    return;
  }
  const log = host.saved?.log(runId) ?? [];
  if (log.length === 0) {
    host.notify(`Run ${runId} has no saved log (.board/runs/${runId}.log.jsonl)`, "error");
    return;
  }
  host.view = {
    kind: "savedLog",
    runId,
    run,
    log,
    past: host.becameOf(run),
    ...(back ? { back } : {}),
    ...(ticketId ? { ticketId } : {}),
  };
}

export function handleSavedLogInput(host: BoardHost, data: string, view: Extract<View, { kind: "savedLog" }>): void {
  if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
    if (view.back) host.view = view.back;
    else {
      host.view = { kind: "board" };
      host.selectedId = view.ticketId ?? view.runId;
    }
    return;
  }
  const { pane } = host;
  const step = scrollKey(data);
  if (matchesKey(data, "up") || data === "k") pane.scrollBy(-1);
  else if (matchesKey(data, "down") || data === "j") pane.scrollBy(1);
  else if (step) pane.scrollBy(scrollLines(step, pane.page));
  else if (data === " ") pane.scrollBy(pane.page);
  else if (data === "b") pane.scrollBy(-pane.page);
  else if (matchesKey(data, "home") || data === "g") pane.scrollTo("start");
  else if (matchesKey(data, "end") || data === "G") pane.scrollTo("end");
}

export function handleWatchInput(host: BoardHost, data: string, view: Extract<View, { kind: "watch" }>): void {
  if (matchesKey(data, "escape")) {
    host.view = { kind: "board" };
    host.selectedId = view.runId;
    return;
  }
  if (matchesKey(data, "ctrl+x")) {
    confirmAbort(host, view.runId);
    return;
  }
  if (matchesKey(data, "tab")) {
    view.mode = view.mode === "steer" ? "followUp" : "steer";
    return;
  }
  // the steer field has the focus: ctrl+u/ctrl+d edit it
  const step = scrollKey(data, { ctrl: false });
  if (matchesKey(data, "up")) host.pane.scrollBy(-1);
  else if (matchesKey(data, "down")) host.pane.scrollBy(1);
  else if (step) host.pane.scrollBy(scrollLines(step, host.pane.page));
  // in a text being typed they move the cursor
  else if (matchesKey(data, "end") && !host.steerInput.getValue()) host.pane.scrollTo("end");
  else if (matchesKey(data, "home") && !host.steerInput.getValue()) host.pane.scrollTo("start");
  else if (matchesKey(data, "enter")) {
    const text = host.steerInput.getValue().trim();
    if (!text) return;
    if (!host.manager.canSteer(view.runId)) {
      host.notify("No agent stage is running that can be steered", "error");
      return;
    }
    host.steerInput.setValue("");
    const label = view.mode === "steer" ? "Steer" : "Follow-up";
    void host.attempt(() => host.manager.steer(view.runId, text, view.mode), `${label} sent`);
  } else {
    host.steerInput.handleInput(data);
  }
}
