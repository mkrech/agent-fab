// Where a run stands, derived from its state (not from the graph): working, waiting for the person,
// being verified, or done and to be merged. board_status names it, the details color it.

import type { RunState } from "../engine/types.ts";

export type Column = "working" | "pending" | "verify" | "merge";

export function columnFor(state: RunState): Column {
  switch (state.status) {
    case "waiting":
      return "pending";
    case "running": {
      // Nodes with a phase attribute: plan is always in Working, verify in Verify,
      // work in Working until the verify phase has started once
      switch (state.currentPhase) {
        case "plan":
          return "working";
        case "verify":
          return "verify";
        case "work":
          return state.verifyStarted ? "verify" : "working";
      }
      const type = state.currentType;
      if (type === "command" || type === "conditional") return "verify";
      return state.verifyStarted ? "verify" : "working";
    }
    default:
      // succeeded, failed, cancelled, interrupted: done, ready to merge or clean up
      return "merge";
  }
}

/** Order of the runs: waiting ones first by age, otherwise most recent activity on top */
export function sortRuns(runs: RunState[]): RunState[] {
  return [...runs].sort((a, b) => {
    if (a.status === "waiting" && b.status === "waiting") return (a.pending?.createdAt ?? 0) - (b.pending?.createdAt ?? 0);
    return b.updatedAt - a.updatedAt;
  });
}
