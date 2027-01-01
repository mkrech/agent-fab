// The run keys that work in more than one view (the list and the details): steer, watch, answer,
// merge, pull request, discard, cancel, resume, return, finish the version, budget, diff and update.

import { openDiff } from "./diff-view.ts";
import type { BoardHost } from "./host.ts";
import {
  confirmAbort,
  confirmDeliver,
  confirmDiscard,
  confirmMerge,
  confirmReturn,
  editBudget,
  finishAfterVersion,
  offerUpdate,
  openAnswer,
  openShell,
  resumeRun,
} from "./run-actions.ts";
import { openWatch } from "./watch-view.ts";

export function handleCommonRunKeys(host: BoardHost, data: string, runId: string | undefined): boolean {
  switch (data) {
    case "w":
      openWatch(host, runId);
      return true;
    case "s":
      openWatch(host, runId);
      return true;
    case "a":
      openAnswer(host, runId);
      return true;
    case "m":
      confirmMerge(host, runId);
      return true;
    case "p":
      confirmDeliver(host, runId);
      return true;
    case "d":
      confirmDiscard(host, runId);
      return true;
    case "x":
      confirmAbort(host, runId);
      return true;
    case "r":
      resumeRun(host, runId);
      return true;
    case "R":
      confirmReturn(host, runId);
      return true;
    case "f":
      finishAfterVersion(host, runId);
      return true;
    case "b":
      editBudget(host, runId);
      return true;
    case "D":
      void openDiff(host, runId);
      return true;
    case "u":
      offerUpdate(host, runId);
      return true;
    case "S":
      openShell(host, runId);
      return true;
  }
  return false;
}
