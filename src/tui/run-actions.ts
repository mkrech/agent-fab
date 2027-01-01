// Run actions shared by the views: the questions before merge, update, delivery, return with
// notes, discard and resume, and the rest of the run keys.

import { deliveredTicket } from "../board/backlog.ts";
import { nextBudget } from "../board/manager.ts";
import type { MaybePromise } from "../board/board.ts";
import { boxGoneMessage, filesKind, filesOf, worktreeNoBoxMessage } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { ConfirmDialog, InputDialog, NotesDialog, QuestionDialog } from "./dialogs.ts";
import type { BoardHost } from "./host.ts";

/** Run next unless the check names a reason not to (shown as an error) */
function unlessBlocked(host: BoardHost, check: MaybePromise<string | undefined>, next: () => void): void {
  void Promise.resolve(check).then(
    (blocker) => {
      if (blocker) host.notify(blocker, "error");
      else next();
      host.tui.requestRender();
    },
    (err: Error) => {
      host.notify(err.message, "error");
      host.tui.requestRender();
    },
  );
}

export function openAnswer(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  if (!run.pending) {
    host.notify("This run is not waiting for an answer");
    return;
  }
  const question = run.pending;
  host.dialog = new QuestionDialog(
    run,
    question,
    (answer) => {
      host.dialog = undefined;
      void Promise.resolve(host.manager.answer(run.id, answer)).then(
        (ok) => {
          if (!ok) host.notify("The question is no longer open", "error");
          host.tui.requestRender();
        },
        (err: Error) => host.notify(err.message, "error"),
      );
      host.tui.requestRender();
    },
    () => {
      host.dialog = undefined;
    },
  );
}

export function confirmMerge(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  unlessBlocked(host, host.manager.mergeBlocker(run.id), () => checkBaseThenMerge(host, run.id));
}

function checkBaseThenMerge(host: BoardHost, runId: string): void {
  // the base moved since the run started: bring it up to date first, its checks and review
  // did not see what landed meanwhile (with conflicts, m could not merge it at all)
  void host.manager.needsUpdate(runId).then(
    (stale) => {
      if (stale) offerUpdate(host, runId, stale, true);
      else askMerge(host, runId);
      host.tui.requestRender();
    },
    () => {
      askMerge(host, runId);
      host.tui.requestRender();
    },
  );
}

/** u, or m on a stale run: confirm bringing the run up to date with its base */
export function offerUpdate(host: BoardHost, runId: string | undefined, stale?: { behind: number; conflicts: string[] }, fromMerge = false): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  unlessBlocked(host, host.manager.updateBlocker(run.id), () => askUpdate(host, run.id, stale, fromMerge));
}

function askUpdate(host: BoardHost, runId: string, stale: { behind: number; conflicts: string[] } | undefined, fromMerge: boolean): void {
  const run = host.manager.get(runId)?.state;
  if (!run) return;
  const status = stale ?? run.baseStatus;
  const behind = status ? `${run.baseBranch} has ${status.behind} new commit(s) since this run started. ` : "";
  const conflicts = status?.conflicts.length ? `They conflict with it in: ${status.conflicts.join(", ")}; an agent resolves that. ` : "";
  const why = fromMerge ? "Before merging, bring the run up to date: " : "";
  host.dialog = new ConfirmDialog(
    "Update with base",
    `${why}${behind}${conflicts}Merge ${run.baseBranch} into ${run.branch}, then run checks and review again? The run goes back to Verify; merge it with m afterwards.`,
    () => {
      host.dialog = undefined;
      if (host.view.kind !== "board") host.view = { kind: "board" };
      void host.attempt(() => host.manager.update(run.id), `Run ${run.id}: updating with ${run.baseBranch}`);
    },
    () => {
      host.dialog = undefined;
    },
  );
}

function askMerge(host: BoardHost, runId: string): void {
  const run = host.manager.get(runId)?.state;
  if (!run) return;
  const target = host.manager.mergeTarget(run.id)!;
  const note = run.versions?.length
    ? ` The last published version ${target.label} is merged; later, unpublished changes are not.`
    : "";
  host.dialog = new ConfirmDialog(
    "Merge",
    `Merge ${target.label} into ${run.baseBranch} with --no-ff and remove the ${filesOf(run)}?${note}`,
    () => {
      host.dialog = undefined;
      if (host.view.kind !== "board") host.view = { kind: "board" };
      void host.attempt(async () => {
        const notice = await host.manager.merge(run.id);
        host.notify(notice ?? `${target.label} merged into ${run.baseBranch}`);
      });
    },
    () => {
      host.dialog = undefined;
    },
  );
}

export function confirmDeliver(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  unlessBlocked(host, host.manager.deliverBlocker(run.id), () => askDeliver(host, run.id));
}

function askDeliver(host: BoardHost, runId: string): void {
  const run = host.manager.get(runId)?.state;
  if (!run) return;
  host.dialog = new ConfirmDialog(
    "Pull request",
    `Push ${run.branch} to origin and open a pull/merge request against ${run.baseBranch}? ` +
      "agent-fab then waits for CI; if it is red, an agent fixes it and pushes again. Needs gh or glab, logged in.",
    () => {
      host.dialog = undefined;
      if (host.view.kind !== "board") host.view = { kind: "board" };
      void host.attempt(async () => host.manager.deliver(run.id), `Run ${run.id}: delivering as PR/MR`);
    },
    () => {
      host.dialog = undefined;
    },
  );
}

export function confirmDiscard(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  if (run.status === "running" || run.status === "waiting") {
    host.notify("Cancel active runs with x first", "error");
    return;
  }
  // delivered and merged on the forge: d finishes the run instead of discarding it
  const delivered = deliveredTicket(run, host.backlog.all());
  if (delivered) {
    host.dialog = new ConfirmDialog(
      "Done",
      `Run ${run.id} is delivered: ticket ${delivered.number} is ${delivered.status} in ${run.baseBranch}. Remove ${run.box ? "its " : ""}${filesOf(run)} and the local branch ${run.branch}? The pull/merge request and the pushed branch stay as they are.`,
      () => {
        host.dialog = undefined;
        if (host.view.kind !== "board") host.view = { kind: "board" };
        void host.attempt(() => host.manager.discard(run.id, "delivered"), `Run ${run.id} done`);
      },
      () => {
        host.dialog = undefined;
      },
    );
    return;
  }
  host.dialog = new ConfirmDialog(
    "Discard",
    `Discard run ${run.id}? ${run.box ? "Its box" : `Worktree ${run.worktree}`} and branch ${run.branch} will be deleted. This cannot be undone.`,
    () => {
      host.dialog = undefined;
      if (host.view.kind !== "board") host.view = { kind: "board" };
      void host.attempt(() => host.manager.discard(run.id), `Run ${run.id} discarded`);
    },
    () => {
      host.dialog = undefined;
    },
    true,
  );
}

/** R on a finished run: ask what should be better, then send it back to its agent */
export function confirmReturn(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  unlessBlocked(host, host.manager.returnBlocker(run.id), () => askReturn(host, run.id));
}

function askReturn(host: BoardHost, runId: string): void {
  const run = host.manager.get(runId)?.state;
  if (!run) return;
  const open = (initial: { notes?: string; error?: string } = {}): NotesDialog => new NotesDialog(
    "Return run",
    `Send run ${run.id} (${run.title}) back with what should be better. Changes made in the ${filesKind(run)} by hand are committed first; its agent continues its session, and checks and review run again.`,
    (notes) => {
      host.dialog = undefined;
      if (host.view.kind !== "board") host.view = { kind: "board" };
      void host.manager.returnRun(run.id, notes).then(
        () => {
          host.notify(`Run ${run.id}: returned with notes`);
          host.tui.requestRender();
        },
        (err: Error) => {
          // refused after sending: show the dialog again with the notes and the reason
          host.dialog = open({ notes, error: err.message });
          host.tui.requestRender();
        },
      );
    },
    () => {
      host.dialog = undefined;
    },
    initial,
  );
  host.dialog = open();
}

export function confirmAbort(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run || (run.status !== "running" && run.status !== "waiting")) return;
  host.dialog = new ConfirmDialog(
    "Cancel",
    `Cancel run ${run.id} (${run.title})? pi is stopped, the ${filesKind(run)} is kept.`,
    () => {
      host.dialog = undefined;
      void host.attempt(() => host.manager.cancel(run.id), `Run ${run.id} cancelled`);
    },
    () => {
      host.dialog = undefined;
    },
    true,
  );
}

/** S: a shell in the run's box, opened for it and closed again when the shell ends */
export function openShell(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  if (!run.box) {
    host.notify(worktreeNoBoxMessage(run), "error");
    return;
  }
  if (run.box.gone) {
    host.notify(boxGoneMessage(run), "error");
    return;
  }
  host.shell(run.id);
}

export function resumeRun(host: BoardHost, runId: string | undefined): void {
  if (!runId) return;
  const run = host.manager.get(runId)?.state;
  if (!run) return;
  unlessBlocked(host, host.manager.resumeBlocker(runId), () => {
    void host.attempt(async () => host.manager.resume(runId), `Run ${runId} resumed at ${run.currentNode}`);
  });
}

/** Soft stop: finish the current version first */
export function finishAfterVersion(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  if (run.stopRequested) {
    host.notify("Stop already requested");
    return;
  }
  void Promise.resolve(host.manager.requestStop(run.id)).then(
    (ok) => {
      if (ok) host.notify(`Run ${run.id}: stop requested after the current version (cancel immediately: x)`);
      else host.notify("The run is not running", "error");
      host.tui.requestRender();
    },
    (err: Error) => host.notify(err.message, "error"),
  );
}

export function editBudget(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  const current = run.budgetMs !== undefined ? `${Math.round(run.budgetMs / 60_000)}m` : "no budget";
  host.dialog = new InputDialog(
    "Time budget",
    `Current: ${current}. New total budget (e.g. 45m, 2h) or change (+15m, -5m):`,
    run.budgetMs !== undefined ? "+15m" : "30m",
    (value) => {
      try {
        nextBudget(run.budgetMs, value);
      } catch (err) {
        return (err as Error).message;
      }
      host.dialog = undefined;
      void (async () => {
        try {
          const ms = await host.manager.setBudget(run.id, value);
          host.notify(`Run ${run.id}: budget ${Math.round(ms / 60_000)} min`);
        } catch (err) {
          host.notify((err as Error).message, "error");
        }
        host.tui.requestRender();
      })();
      return undefined;
    },
    () => {
      host.dialog = undefined;
    },
  );
}

/** On start: offer to resume interrupted runs */
export function offerResume(host: BoardHost): void {
  void Promise.resolve(host.manager.resumable()).then(
    (runs) => askResume(host, runs),
    () => {},
  );
}

function askResume(host: BoardHost, runs: RunState[]): void {
  if (runs.length === 0 || host.dialog) return;
  const list = runs.map((r) => `• ${r.id} ${r.title.slice(0, 50)} (at ${r.currentNode})`).join("\n");
  host.dialog = new ConfirmDialog(
    "Interrupted runs",
    `${runs.length} run(s) were interrupted when agent-fab last quit:\n${list}\n\nResume now? You can resume them individually later with r on its line.`,
    () => {
      host.dialog = undefined;
      for (const r of runs) {
        Promise.resolve()
          .then(() => host.manager.resume(r.id))
          .catch((err: Error) => host.notify(`${r.id}: ${err.message}`, "error"))
          .finally(() => host.tui.requestRender());
      }
      host.tui.requestRender();
    },
    () => {
      host.dialog = undefined;
      host.tui.requestRender();
    },
  );
  host.tui.requestRender();
}

export function confirmQuit(host: BoardHost): void {
  // the daemon keeps the runs going
  if (host.onStop) {
    host.onQuit();
    return;
  }
  const active = host.manager.list().filter((r) => r.status === "running" || r.status === "waiting").length;
  if (active === 0) {
    host.onQuit();
    return;
  }
  host.dialog = new ConfirmDialog(
    "Quit",
    `${active} run(s) are still active. Quitting cancels them and saves them as interrupted. Worktrees are kept.`,
    () => host.onQuit(),
    () => {
      host.dialog = undefined;
    },
    true,
  );
}

/** Q: stop the daemon; it cancels active runs and saves them as interrupted */
export function confirmStop(host: BoardHost, stop: () => void): void {
  const active = host.manager.list().filter((r) => r.status === "running" || r.status === "waiting").length;
  if (active === 0) {
    stop();
    return;
  }
  host.dialog = new ConfirmDialog(
    "Stop the daemon",
    `${active} run(s) are still active. Stopping the daemon cancels them and saves them as interrupted; resume them with r. Worktrees are kept. (q only disconnects, and they keep running.)`,
    () => {
      host.dialog = undefined;
      stop();
    },
    () => {
      host.dialog = undefined;
    },
    true,
  );
}
