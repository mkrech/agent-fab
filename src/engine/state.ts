import type { Workflow } from "../workflow/model.ts";
import { str } from "../workflow/model.ts";
import { render } from "../workflow/template.ts";
import type { RunState } from "./types.ts";

export interface NewRunOptions {
  id: string;
  title: string;
  workflow: Workflow;
  workflowPath: string;
  repo: string;
  repoName: string;
  /** Left out for a run in a box */
  worktree?: string;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  vars?: Record<string, string>;
  sandbox?: string;
}

/** Sandbox provider of a run; run files from before sandboxes count as none */
export function sandboxOf(run: Pick<RunState, "sandbox">): string {
  return run.sandbox ?? "none";
}

/** What holds the run's files, for messages */
export function filesKind(run: { box?: unknown }): "box" | "worktree" {
  return run.box ? "box" : "worktree";
}

/** Where the run's files are, for messages: "worktree /path" or "box (agent-fab shell <id>, agent-fab files <id>)" */
export function filesOf(run: { id: string; worktree?: string; box?: { gone?: boolean } | "there" | "gone" }): string {
  if (!run.box && run.worktree) return `worktree ${run.worktree}`;
  if (!run.box) return "worktree";
  const gone = typeof run.box === "string" ? run.box === "gone" : run.box.gone;
  return gone ? "box (gone)" : `box (agent-fab shell ${run.id}, agent-fab files ${run.id})`;
}

/** Why a run whose box is gone cannot go on, and what still can be done with it */
export function boxGoneMessage(run: Pick<RunState, "id" | "branch">): string {
  return `The run's box is gone, and with it what was not committed there: agent-fab shell and agent-fab files cannot reach it any more. The commits that came out of it are on ${run.branch}: merge them, or discard the run and start again`;
}

/** Shown before a shell in a run's box, which has no terminal of its own and so no prompt */
export function shellHint(id: string): string {
  return `Shell in the box of run ${id}, without a prompt: exit or ^D ends it, ^C too`;
}

/** Why a run without a box (`none`) cannot be looked into: its files are in its worktree */
export function worktreeNoBoxMessage(run: Pick<RunState, "id" | "worktree">): string {
  return `Run ${run.id} is not in a box (sandbox "none"): its files are in the worktree ${run.worktree}. Look there directly, or open a shell or editor in that folder`;
}

/** Delivering a sandboxed run from the host is not available yet */
export const SANDBOX_DELIVERY_REFUSED =
  "Delivering a sandboxed run as a pull/merge request is not available yet. Merge it locally with m instead, or run it with \"sandbox\": \"none\".";

/** pull_request=true cannot deliver a sandboxed run; the message says so */
export function sandboxPullRequestRefused(sandbox: string): string {
  return (
    `pull_request=true: delivering a sandboxed run (${sandbox}) as a pull/merge request is not available yet. ` +
    'Use a workflow without pull_request=true and merge locally with m, or set "sandbox": "none" in .board/config.json.'
  );
}

/** Render the graph's goal; without a goal attribute the title (the task) is the goal */
export function resolveGoal(workflow: Workflow, title: string, inputs: Record<string, string>, vars: Record<string, string> = {}): string {
  const raw = str(workflow.attrs, "goal");
  if (!raw) return title;
  return render(raw, { inputs, vars });
}

export function createRunState(options: NewRunOptions): RunState {
  const now = Date.now();
  return {
    id: options.id,
    title: options.title,
    workflowPath: options.workflowPath,
    workflowName: options.workflow.name,
    repo: options.repo,
    repoName: options.repoName,
    worktree: options.worktree ?? "",
    ...(options.worktree === undefined ? { box: {} } : {}),
    branch: options.branch,
    baseBranch: options.baseBranch,
    inputs: options.inputs,
    goal: resolveGoal(options.workflow, options.title, options.inputs, options.vars),
    sandbox: options.sandbox ?? "none",
    status: "running",
    verifyStarted: false,
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

/** URL of the pull/merge request a run opened (context key pr_url, set by scripts/forge/pr-create.sh) */
export function prUrlOf(state: RunState): string | undefined {
  const url = state.context.pr_url;
  return typeof url === "string" && url.trim() !== "" ? url.trim() : undefined;
}

/** Context key: how the delivery as PR/MR was started ("auto" by pull_request=true, "manual" by p) */
export const DELIVERY_KEY = "internal.delivery";
/** Context key: house node of the delivery, so a failed delivery can be told apart from a failed run */
export const DELIVERY_NODE_KEY = "internal.delivery_node";

/** Context key: house node of the update with the base branch, so a failed update can be told apart */
export const UPDATE_NODE_KEY = "internal.update_node";
/** Context key: the base branch the update merges in (read by lib/update.dot as inputs.base) */
export const UPDATE_BASE_KEY = "update_base";

/** Is the run's current node the update node or inside it? */
export function inUpdate(state: RunState): boolean {
  const house = state.context[UPDATE_NODE_KEY];
  const node = state.currentNode;
  return typeof house === "string" && node !== undefined && (node === house || node.startsWith(`${house}/`));
}

/** Is the run's current node the delivery node or inside it? */
export function inDelivery(state: RunState): boolean {
  const house = state.context[DELIVERY_NODE_KEY];
  const node = state.currentNode;
  return typeof house === "string" && node !== undefined && (node === house || node.startsWith(`${house}/`));
}

/** Did the run fail on a model error outside its delivery or update (those are retried with p or u)? */
export function resumableModelError(state: RunState): boolean {
  return state.modelError === true && !inDelivery(state) && !inUpdate(state);
}

/**
 * Can the run be resumed where it stopped? Interrupted and cancelled runs can, and so can a run
 * that failed on a model error. The runner and resumeBlocker share this rule; the runner also
 * needs a current node.
 */
export function resumableStatus(state: RunState): boolean {
  if (state.status === "interrupted" || state.status === "cancelled") return true;
  return state.status === "failed" && resumableModelError(state);
}

/** The error text shown when a failure can be resumed, without adding the hint twice */
export function errorWithResumeHint(error: string | undefined, resumable: boolean): string {
  const text = error ?? "failed";
  if (!resumable || /resume with r/i.test(text)) return text;
  return `${text} — resume with r`;
}

/** Failed stage right before the final exit, if the run got to the exit that way */
export function failedBeforeExit(state: RunState): string | undefined {
  const last = state.history.at(-1);
  if (last?.type !== "exit") return undefined;
  const before = state.history.at(-2);
  return before?.status === "failed" ? before.nodeId : undefined;
}

/**
 * Why a run cannot be merged (key m), judged from its state alone; undefined if it can:
 * successful runs always, finished runs with a published version too.
 */
export function mergeStateBlocker(s: RunState): string | undefined {
  const pr = prUrlOf(s);
  if (pr) return `This run was delivered as a pull/merge request (${pr}); merge it there, then finish the run with d`;
  if (s.status === "succeeded") return undefined;
  // a failed update leaves the run as it was before it: still mergeable after a look, or u again
  if (s.status === "failed" && inUpdate(s)) return undefined;
  if (s.status === "running" || s.status === "waiting") return "The run is still active";
  // the work succeeded, only its delivery failed before a request was opened: merging locally is fine
  if (s.status === "failed" && inDelivery(s)) return undefined;
  if ((s.versions?.length ?? 0) > 0) return undefined;
  return "Only successfully finished runs or runs with a published version can be merged";
}

/**
 * Why a run cannot be delivered as a pull/merge request (key p), judged from its state alone;
 * undefined if it can. The board additionally checks that the delivery file can be loaded.
 */
export function deliveryStateBlocker(state: RunState): string | undefined {
  if (state.status === "running" || state.status === "waiting") return "The run is still active";
  if ((state.versions?.length ?? 0) > 0) {
    return "Runs with versions are merged with m: a PR/MR would contain the work after the last version, too";
  }
  // a failed delivery can be tried again, also when its request is already open
  if (state.status === "failed" && inDelivery(state)) return undefined;
  const pr = prUrlOf(state);
  if (pr) return `The run was already delivered as a pull/merge request (${pr})`;
  if (state.status === "failed") return "Only successful runs can be delivered (or a failed delivery tried again)";
  if (state.status !== "succeeded") return "Resume the run with r first; only finished runs can be delivered";
  const failed = failedBeforeExit(state);
  if (failed) return `The run reached the exit after the failed stage ${failed}; only runs that succeeded can be delivered`;
  return undefined;
}
