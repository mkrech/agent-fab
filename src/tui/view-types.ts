// What the board's views are and what the screen (src/ui/) needs from them.

import type { LogEntry, RunState } from "../engine/types.ts";
import type { StatusTerminal } from "./board-status.ts";

export type View =
  | { kind: "board" }
  /** `past`: the saved run of a ticket, which left the board; it is only looked at */
  | { kind: "detail"; runId: string; stageIndex: number; scroll: number; follow: boolean; past?: { run: RunState; ticketId: string } }
  | { kind: "watch"; runId: string; mode: "steer" | "followUp" }
  /** The saved log of a run that left the board: read-only, without the steer field */
  | { kind: "savedLog"; runId: string; run: RunState; log: readonly LogEntry[]; past?: string; back?: Extract<View, { kind: "detail" }>; ticketId?: string }
  /** `back`: the view esc returns to instead of the board */
  | { kind: "diff"; runId: string; text: string; back?: Extract<View, { kind: "detail" }> }
  | { kind: "ticket"; ticketId: string; scroll: number; back?: Extract<View, { kind: "detail" }> }
  | { kind: "autopilot"; selected: number; scroll: number };

/** The size of the screen, and where the board's status and title go (headless: nowhere) */
export interface Terminal extends Partial<StatusTerminal> {
  rows: number;
  columns: number;
}

/** The live log or the diff, which the screen draws and scrolls in its place */
export interface Pane {
  scrollBy(lines: number): void;
  /** The start, or the end, which a log then follows again */
  scrollTo(edge: "start" | "end"): void;
  /** Lines of it that are in sight */
  readonly page: number;
  /** Lines below the last one in sight */
  readonly below: number;
  /** A diff's next or previous file */
  toFile(direction: 1 | -1): void;
  /** A diff side by side or unified */
  toggleSplit(): void;
}

/** What the screen draws in the place the lines leave empty */
export type Body = { kind: "log"; run: RunState; log: readonly LogEntry[] } | { kind: "diff"; text: string };

export interface Screen {
  /** As many as the screen has rows, each as wide as it */
  lines: string[];
  body?: { left: number; top: number; width: number; height: number; content: Body };
  /** Drawn over the rest, in the middle */
  dialog?: string[];
}

/** From this width on v puts the details beside the list */
export const SPLIT_MIN_WIDTH = 110;
