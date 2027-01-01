// The small surface of the board's core that its view modules get: the shared state, and how to
// show a message or run an action. Core: app.ts.

import type { Backlog, Ticket } from "../board/backlog.ts";
import type { Board } from "../board/board.ts";
import type { SavedRuns } from "../board/saved-runs.ts";
import type { RunState } from "../engine/types.ts";
import type { Dialog } from "./dialogs.ts";
import type { Input } from "./input.ts";
import type { Pane, Terminal, View } from "./view-types.ts";

export interface BoardHost {
  readonly manager: Board;
  readonly backlog: Backlog;
  readonly saved: SavedRuns | undefined;
  readonly terminal: Terminal;
  readonly pane: Pane;
  readonly demo: boolean;
  readonly tui: { requestRender(): void };
  readonly onQuit: () => void;
  readonly onStop: (() => void) | undefined;
  readonly folds: Map<string, boolean>;
  readonly checks: Set<string>;
  readonly steerInput: Input;
  view: View;
  dialog: Dialog | undefined;
  selectedId: string | undefined;
  allDone: boolean;
  listIndex: number;
  filter: string;
  filterActive: boolean;
  split: boolean;
  notify(text: string, level?: "info" | "error"): void;
  attempt(action: () => Promise<unknown>, success?: string): Promise<void>;
  /** Open a shell in the run's box (key S); without a terminal it says why */
  shell(runId: string): void;
  becameOf(run: RunState): string;
  ticketOf(run: RunState): Ticket | undefined;
}
