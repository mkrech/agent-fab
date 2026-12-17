// Watch: what is around the live log of a run, which the screen draws (src/ui/log-pane.ts): its
// title and state above, the steer input and the keys below.

import type { RunState } from "../engine/types.ts";
import { statusLine } from "./run-status.ts";
import { c, fit, spread } from "./draw.ts";

export interface WatchModel {
  run: RunState;
  /** Lines of the log below the last one in sight; 0 = follows the end */
  below: number;
  inputLine: string;
  mode: "steer" | "followUp";
  canSteer: boolean;
  now: number;
}

/** Lines above and below the log */
export const WATCH_TOP = 2;
export const WATCH_BOTTOM = 3;

export function renderWatch(model: WatchModel, width: number, height: number): string[] {
  const { run } = model;
  const out: string[] = [];
  out.push(spread(` ${c.gray("←")} ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.white(run.title)} ${c.darkGray("·")} ${c.magenta(run.currentNode ?? "")}`, statusLine(run, model.now) + " ", width));
  out.push(c.darkGray("─".repeat(width)));

  while (out.length < height - WATCH_BOTTOM) out.push("");

  out.push(c.darkGray("─".repeat(width)));
  const label = model.mode === "steer" ? "steer ›" : "follow-up ›";
  if (model.canSteer) {
    out.push(fit(` ${c.magenta(label)} ${model.inputLine}`, width));
  } else {
    out.push(fit(c.gray(" (steering is only possible during agent and prompt stages)"), width));
  }
  const scrollInfo = model.below > 0 ? c.orange(` ↑${model.below} lines – End follows the end again `) : "";
  out.push(
    spread(
      c.gray(" ⏎ send  tab steer/follow-up  ↑↓ ⇧↑↓ PgUp/PgDn scroll  ctrl+x abort  esc back"),
      scrollInfo,
      width,
    ),
  );
  return out.slice(0, height).map((l) => fit(l, width));
}
