// Executes a workflow graph: one node after another, edge selection as in Fabro.
// The executors do the actual work (pi over RPC, shell, git); the runner takes care of
// ordering, context, visit counters, retries, human gates and cancellation.

import { randomUUID } from "node:crypto";
import { buildGate, edgeMatchesLabel, matchOption } from "../workflow/human.ts";
import { type Workflow, type WorkflowEdge, type WorkflowNode, agentOf, bool, graphAttrs, int, outgoing, parseDuration, returnTarget, startNode, str } from "../workflow/model.ts";
import { type Outcome, type RoutingDirective, extractDirective } from "../workflow/routing.ts";
import { type StageOutcome, retryTarget, selectNext } from "../workflow/select.ts";
import { innermostHouse } from "../workflow/subflow.ts";
import { parseStylesheet, resolveStyle } from "../workflow/stylesheet.ts";
import { type TemplateScope, pythonQuote, render, shellQuote } from "../workflow/template.ts";
import { budgetStatus, buildDelta, buildPreamble, routingContract } from "./preamble.ts";
import type {
  Executors,
  LlmResult,
  LlmSession,
  LogEntry,
  PendingQuestion,
  PersonMessage,
  QuestionAnswer,
  RunState,
  RunStats,
  StageRecord,
  UiRequest,
  UiResponse,
} from "./types.ts";
import { ModelError, PHASES, type Phase, SetupError } from "./types.ts";
import { DELIVERY_KEY, DELIVERY_NODE_KEY, UPDATE_BASE_KEY, UPDATE_NODE_KEY, errorWithResumeHint, inDelivery, inUpdate, prUrlOf, resumableModelError, resumableStatus, sandboxOf, sandboxPullRequestRefused } from "./state.ts";
import { fabVars } from "../env.ts";
import { refusedHostKey } from "../exec/sandbox-hosts.ts";

export interface RunnerOptions {
  onChange?: (state: RunState) => void;
  onLog?: (entry: LogEntry) => void;
  vars?: Record<string, string>;
  /** Clock (for tests); default Date.now */
  now?: () => number;
  /** Check interval for budget_steer in ms (for tests); default 5000 */
  budgetTickMs?: number;
  /** How long a timed-out agent may take to stop, in ms (for tests); default 30000 */
  abortGraceMs?: number;
  /**
   * Deliver a finished run as a PR/MR (key p): start at the delivery node of the workflow
   * (Workflow.delivery, see loadRunWorkflow) instead of resuming or starting.
   */
  deliver?: boolean;
  /**
   * Bring a finished run up to date with its base branch (key u): start at the update node
   * (Workflow.update, see loadRunWorkflow) instead of resuming or starting.
   */
  update?: boolean;
  /**
   * Return a finished run with notes (key R): record the notes as a stage of their own and go on
   * at the workflow's return_to agent stage, or its first agent stage, with fresh visit counters.
   */
  returnNotes?: string;
  /**
   * Does the run have changes a pull/merge request would contain? pull_request=true skips runs
   * without, as Fabro does (pr-create.sh refuses them too). Without this option: assumed yes.
   */
  hasChanges?: () => Promise<boolean>;
}

/** Shared thread without thread_id: one per run, and one each for the delivery and update */
const runThread = (node: WorkflowNode) => (node.scope ? `${node.scope.at(-1)}/__run__` : "__run__");

const RETRY_PRESETS: Record<string, number> = { none: 1, standard: 5, aggressive: 5, linear: 3, patient: 3 };
const MAX_CONTEXT_OUTPUT = 20_000;
/** How long a timed-out stage waits for a forced session close (enough for SIGTERM grace + SIGKILL) */
const FORCED_CLOSE_WAIT_MS = 8_000;

/** Net runtime of a run (also for display, without a runner) */
export function elapsedOf(state: RunState, now: number): number {
  return (state.activeMs ?? 0) + (state.activeSince !== undefined && state.finishedAt === undefined ? Math.max(0, now - state.activeSince) : 0);
}

/** How long a run worked so far, without the time it lay interrupted; from its start on if an older run did not count it */
export function workedMs(state: RunState, now: number): number {
  return elapsedOf(state, now) || Math.max(0, (state.finishedAt ?? now) - state.createdAt);
}

/** Remaining budget in ms, undefined without a budget */
export function remainingOf(state: RunState, now: number): number | undefined {
  if (state.budgetMs === undefined) return undefined;
  const used = Math.max(0, elapsedOf(state, now) - (state.budgetBaseMs ?? 0));
  return Math.max(0, state.budgetMs - used);
}

/** First line of the form "FAIL: …", "ERROR: …" or "Fehler: …" without the prefix, at most 200 characters */
export function failLine(output: string): string | undefined {
  for (const line of output.split("\n")) {
    const m = /^\s*(?:FAIL|ERROR|Fehler):\s*(\S.*)$/.exec(line);
    if (m) return m[1]!.trim().slice(0, 200);
  }
  return undefined;
}

class CancelledError extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "CancelledError";
  }
}

interface NodeResult {
  outcome: StageOutcome;
  summary?: string;
  context?: Record<string, unknown>;
  model?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class WorkflowRunner {
  readonly state: RunState;
  private readonly workflow: Workflow;
  private readonly executors: Executors;
  private readonly options: RunnerOptions;
  private readonly threads = new Map<string, LlmSession>();
  /** What each session used, by thread or stage; `earlierStats`: sessions no longer continued, also of earlier runners */
  private readonly sessionStats = new Map<string, RunStats>();
  private readonly earlierStats: RunStats;
  private activeSession: LlmSession | undefined;
  private activeCommand: Promise<unknown> | undefined;
  private commandAbort: AbortController | undefined;
  private pendingAnswer: Deferred<QuestionAnswer> | undefined;
  private cancelled = false;
  /** Why the run was interrupted (see interrupt); it is cancelled then, too */
  private interrupted: string | undefined;
  private cancelling: Promise<void> | undefined;
  /** Sessions being opened (or opened while cancelled), so cancel waits for them and closes them */
  private readonly pendingOpens = new Set<Promise<LlmSession>>();
  /** Pending close of each session; every caller waits for the same promise */
  private readonly closingSessions = new WeakMap<LlmSession, Promise<void>>();
  /** Every session close in progress, so cancel waits for it too */
  private readonly pendingCloses = new Set<Promise<void>>();
  private stylesheet: ReturnType<typeof parseStylesheet> = [];
  private incoming: WorkflowEdge | undefined;
  private budgetTimer: NodeJS.Timeout | undefined;
  private budgetSteered = false;
  /** Hosts already named in the log during the current stage, so each is named once per stage */
  private readonly refusedHosts = new Set<string>();
  /** Order in which the person sent messages to each stage, so concurrent sends stay in order */
  private readonly messageOrder = new WeakMap<StageRecord, number[]>();
  private messageSeq = 0;

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  constructor(workflow: Workflow, state: RunState, executors: Executors, options: RunnerOptions = {}) {
    this.workflow = workflow;
    this.state = state;
    this.executors = executors;
    this.options = options;
    // a resume, an update or a delivery goes on counting from what the run had used
    this.earlierStats = { ...state.stats };
    for (const [key, { stats }] of Object.entries(state.threads ?? {})) {
      if (!stats) continue;
      this.sessionStats.set(key, stats);
      this.earlierStats.tokens -= stats.tokens;
      this.earlierStats.cost -= stats.cost;
    }
    // An interrupted or cancelled run, or one that failed on a model error, with a current node is resumed
    this.returning = options.returnNotes !== undefined;
    this.resuming = !options.deliver && !options.update && !this.returning && resumableStatus(state) && state.currentNode !== undefined;
  }

  /** Is this runner resuming a stopped run? */
  readonly resuming: boolean;
  /** Is this runner returning a finished run with notes? */
  readonly returning: boolean;

  // ---------------------------------------------------------------- External control

  /** Answer to the open question (human gate or extension dialog) */
  answer(questionId: string, answer: QuestionAnswer): boolean {
    if (!this.state.pending || this.state.pending.id !== questionId || !this.pendingAnswer) return false;
    const d = this.pendingAnswer;
    this.pendingAnswer = undefined;
    d.resolve(answer);
    return true;
  }

  async steer(text: string): Promise<boolean> {
    return this.messageActiveStage("steer", text);
  }

  async followUp(text: string): Promise<boolean> {
    return this.messageActiveStage("followUp", text);
  }

  /**
   * Send a message from the person to the running agent. Kept with the stage that got it only
   * once the agent received it; agent-fab's own steers (budget, stop) do not come through here.
   */
  private async messageActiveStage(mode: PersonMessage["mode"], text: string): Promise<boolean> {
    const session = this.activeSession;
    if (!session) return false;
    const stage = this.state.history.at(-1);
    const seq = ++this.messageSeq;
    this.log({ kind: "user", text: `${mode === "steer" ? "steer" : "follow-up"} › ${text}` });
    if (mode === "steer") await session.steer(text);
    else await session.followUp(text);
    if (stage) {
      const messages = (stage.messages ??= []);
      const order = this.messageOrder.get(stage) ?? messages.map(() => Number.NEGATIVE_INFINITY);
      let at = order.findIndex((s) => s > seq);
      if (at < 0) at = messages.length;
      messages.splice(at, 0, { mode, text });
      order.splice(at, 0, seq);
      this.messageOrder.set(stage, order);
      this.changed();
    }
    return true;
  }

  canSteer(): boolean {
    return this.activeSession !== undefined;
  }

  /** Soft stop: finish the current version, then end (condition internal.stop_requested) */
  requestStop(): void {
    if (this.state.stopRequested) return;
    this.state.stopRequested = true;
    this.updateBudgetContext();
    this.log({ kind: "info", text: "Stop requested: ending after the current version" });
    if (bool(this.workflow.attrs, "budget_steer") && this.activeSession) {
      void this.activeSession.steer("Stop requested: finish the current version cleanly and do not start anything new.").catch(() => {});
    }
    this.changed();
  }

  /** Set or change the time budget; undefined removes the budget */
  setBudget(ms: number | undefined): void {
    if (ms === undefined) delete this.state.budgetMs;
    else this.state.budgetMs = ms;
    this.budgetSteered = false;
    this.updateBudgetContext();
    this.log({ kind: "info", text: ms === undefined ? "Time budget removed" : `Time budget set to ${Math.round(ms / 60_000)} min` });
    this.changed();
  }

  /** Net runtime in ms (excluding pauses between interruption and resume) */
  elapsedMs(): number {
    return elapsedOf(this.state, this.now());
  }

  cancel(): Promise<void> {
    this.cancelling ??= this.cancelNow();
    return this.cancelling;
  }

  /**
   * What the run works in is gone, so the stage has no result: ends the run as interrupted, and a
   * resume repeats the stage. False when the run was cancelled before.
   */
  interrupt(reason: string): boolean {
    if (this.cancelled) return false;
    this.interrupted = reason;
    void this.cancel();
    return true;
  }

  private async cancelNow(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.commandAbort?.abort();
    if (this.pendingAnswer) {
      const d = this.pendingAnswer;
      this.pendingAnswer = undefined;
      d.reject(new CancelledError());
    }
    const sessions = new Set<LlmSession>();
    if (this.activeSession) sessions.add(this.activeSession);
    for (const session of this.threads.values()) sessions.add(session);
    this.threads.clear();
    const pendingOpens = [...this.pendingOpens];
    const pendingCloses = [...this.pendingCloses];
    const command = this.activeCommand;
    const stopSession = async (session: LlmSession) => {
      // give a cooperative agent a moment to cancel its turn; an agent that does not answer
      // is stopped by closing its session (which ends its process group)
      const abort = Promise.resolve().then(() => session.abort()).catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([abort, new Promise<void>((resolve) => (timer = setTimeout(resolve, 250)))]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      await this.closeSession(session);
    };
    const waitPendingOpens = Promise.all(
      pendingOpens.map((opening) =>
        opening.then(
          async (session) => {
            await this.closeSession(session);
          },
          () => {},
        ),
      ),
    );
    // a custom executor may return an openSession promise that never settles; a sandbox process
    // in flight is stopped by the manager's sandbox.stopAll and rejects it, then this waits
    let openTimer: NodeJS.Timeout | undefined;
    const boundedPendingOpens = pendingOpens.length
      ? Promise.race([waitPendingOpens, new Promise<void>((resolve) => (openTimer = setTimeout(resolve, 1000)))])
      : Promise.resolve();
    try {
      await Promise.all([
        ...(command ? [command.then(() => {}, () => {})] : []),
        ...[...sessions].map((session) => stopSession(session)),
        ...pendingCloses,
        boundedPendingOpens,
      ]);
    } finally {
      if (openTimer) clearTimeout(openTimer);
      // keep the pending open work handled if it settles after the bounded wait
      void waitPendingOpens;
    }
  }

  /** Close a session once; every caller gets the same pending promise */
  private closeSession(session: LlmSession): Promise<void> {
    const existing = this.closingSessions.get(session);
    if (existing) return existing;
    const closing = Promise.resolve()
      .then(() => session.close())
      .catch(() => {});
    this.closingSessions.set(session, closing);
    this.pendingCloses.add(closing);
    const cleanup = () => {
      this.pendingCloses.delete(closing);
    };
    void closing.then(cleanup, cleanup);
    return closing;
  }

  /** Wait for every session close still in progress (daemon shutdown; also after a timeout) */
  async waitForCloses(): Promise<void> {
    await Promise.all([...this.pendingCloses]);
  }

  // ---------------------------------------------------------------- Execution

  async run(): Promise<RunState> {
    try {
      this.prepare();
      let currentId = this.state.currentNode ?? startNode(this.workflow)?.id;
      if (!currentId) throw new Error("Workflow has no start node");
      if (this.options.deliver) {
        currentId = this.prepareDelivery("manual");
      } else if (this.options.update) {
        currentId = this.prepareUpdate();
      } else if (this.returning) {
        currentId = this.prepareReturn();
      } else if (this.resuming) {
        if (!this.workflow.nodes.has(currentId)) throw new Error(`Cannot resume: node "${currentId}" no longer exists in the workflow`);
        this.prepareResume(currentId);
      }

      while (true) {
        if (this.cancelled) throw new CancelledError();
        const node = this.workflow.nodes.get(currentId);
        if (!node) throw new Error(`Node "${currentId}" does not exist`);

        if (node.type === "exit") {
          const unmet = this.unmetGoalGate();
          if (unmet) {
            const target = retryTarget(this.workflow, unmet);
            // a retry target at the exit (or none) cannot meet the gate
            if (!target || this.workflow.nodes.get(target)?.type === "exit") throw new Error(`Goal gate "${unmet}" not met`);
            this.log({ kind: "info", text: `Goal gate ${unmet} not met, continuing at ${target}` });
            currentId = target;
            this.incoming = undefined;
            continue;
          }
          if (await this.autoDelivery()) {
            currentId = this.prepareDelivery("auto");
            continue;
          }
          this.enterNode(node);
          const stage = this.beginStage(node);
          this.finishStage(stage, "succeeded");
          this.finish("succeeded");
          return this.state;
        }

        let stage: StageRecord | undefined;
        let result: NodeResult;
        try {
          this.enterNode(node);
          stage = this.beginStage(node);
          const before = await this.headOf(node);
          if (this.cancelled) throw new CancelledError();
          result = await this.executeWithRetries(node, stage);
          if (this.cancelled) throw new CancelledError();
          const after = await this.headOf(node);
          if (this.cancelled) throw new CancelledError();
          // lets a review's edge send the run back to the checks when the review changed files
          this.state.context["internal.stage_changed"] = before !== undefined && after !== undefined && before !== after;
        } catch (err) {
          // an error in the delivery or update (e.g. a visit limit) says which one failed
          const house = innermostHouse(node);
          if (!house || err instanceof CancelledError || err instanceof ModelError || this.cancelled) throw err;
          const message = `${this.attachedFailure(house)}: ${(err as Error).message}`;
          throw err instanceof SetupError ? new SetupError(message) : new Error(message);
        }

        const updates = result.context ?? {};
        Object.assign(this.state.context, updates);
        if (bool(node.attrs, "version") && (result.outcome.status === "succeeded" || result.outcome.status === "partially_succeeded")) {
          if (result.summary !== undefined) stage.summary = result.summary;
          await this.publishVersion(node, stage);
          if (this.cancelled) throw new CancelledError();
          result.summary = stage.summary;
        }
        this.updateBudgetContext();
        // A failed delivery or update ends the run; neither falls back to the workflow's retry targets
        // (after an update the worktree keeps its state for a look by hand)
        if (node.type === "stack.manager_loop" && result.outcome.status === "failed") {
          if (result.summary !== undefined) stage.summary = result.summary;
          throw new Error(`${this.attachedFailure(node.id)}${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""}`);
        }
        const selection = selectNext(this.workflow, node.id, result.outcome, this.state.context);
        if (node.type !== "conditional") {
          this.state.context.outcome = selection.status;
          if (result.outcome.preferredLabel !== undefined) this.state.context.preferred_label = result.outcome.preferredLabel;
          else delete this.state.context.preferred_label;
        }
        // for an edge further on that depends on this verdict, e.g. of the first of two reviews
        const label = result.outcome.preferredLabel;
        if (label === undefined) delete this.state.context[`internal.label.${node.id}`];
        else this.state.context[`internal.label.${node.id}`] = outgoing(this.workflow, node.id).find((e) => edgeMatchesLabel(e, label))?.label ?? label;
        stage.route = selection.reason;
        if (result.summary !== undefined) stage.summary = result.summary;
        if (result.model !== undefined) stage.model = result.model;
        if (selection.next) stage.next = selection.next;
        this.finishStage(stage, selection.status);

        if (!selection.next) {
          // In the delivery: the stage and what went wrong, without the graph jargon ("no edge for failed")
          const house = innermostHouse(node);
          const why = selection.status !== "failed"
            ? `No matching edge from "${node.id}" (${selection.reason})`
            : house && house === this.workflow.delivery
              ? `${node.id}: ${result.summary || result.outcome.failureReason || "failed"}`
              : `"${node.id}" failed${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""} (${selection.reason})`;
          throw new Error(house ? `${this.attachedFailure(house)}: ${why}` : why);
        }
        this.incoming = selection.edge;
        currentId = selection.next;
      }
    } catch (err) {
      if (err instanceof CancelledError || this.cancelled) {
        this.markRunningStage("cancelled", this.interrupted);
        if (this.interrupted !== undefined) {
          this.state.lost = true;
          this.state.error = this.interrupted;
        }
        this.finish(this.interrupted !== undefined ? "interrupted" : "cancelled");
      } else {
        const modelError = err instanceof ModelError;
        if (modelError) this.state.modelError = true;
        else delete this.state.modelError;
        const message = errorWithResumeHint((err as Error).message, resumableModelError(this.state));
        if (err instanceof SetupError) this.log({ kind: "error", text: `${this.state.currentNode}: ${message}` });
        this.markRunningStage("failed", message);
        this.state.error = message;
        this.finish("failed");
      }
      return this.state;
    } finally {
      await this.closeAllSessions();
    }
  }

  private prepare(): void {
    const scope = this.templateScope(false);
    const sheet = str(this.workflow.attrs, "model_stylesheet");
    if (sheet) this.stylesheet = parseStylesheet(render(sheet, scope));
    this.state.context["graph.goal"] = this.state.goal;
    this.state.context["internal.run_id"] = this.state.id;
    this.state.context["internal.work_dir"] = this.state.worktree;
    this.state.threads ??= {};
    this.state.versions ??= [];
    this.state.activeMs ??= 0;
    this.state.activeSince = this.now();
    delete this.state.modelError;
    delete this.state.lost;
    // not when resuming in the delivery or update, which run without the budget (see prepareDelivery)
    if (this.state.budgetMs === undefined && !inDelivery(this.state) && !inUpdate(this.state)) {
      const budget = parseDuration(str(this.workflow.attrs, "budget"));
      if (budget !== undefined) this.state.budgetMs = budget;
    }
    this.updateBudgetContext();
    if (this.state.budgetMs !== undefined && bool(this.workflow.attrs, "budget_steer")) {
      this.budgetTimer = setInterval(() => this.budgetTick(), this.options.budgetTickMs ?? 5000);
      this.budgetTimer.unref?.();
    }
    if (this.resuming) {
      this.state.resumes = (this.state.resumes ?? 0) + 1;
      delete this.state.error;
      delete this.state.finishedAt;
      delete this.state.pending;
    }
    this.state.status = "running";
    this.changed();
  }

  /** Start of the error when the delivery or the update (house node houseId) fails */
  private attachedFailure(houseId: string): string {
    return houseId === this.workflow.delivery ? "Delivery as PR/MR failed" : `Update with ${this.state.baseBranch} failed`;
  }

  /**
   * pull_request=true: at the exit, continue with the delivery once, unless the run got there
   * over a failed stage or already has a PR/MR.
   */
  private async autoDelivery(): Promise<boolean> {
    if (!bool(this.workflow.attrs, "pull_request") || !this.workflow.delivery) return false;
    if (sandboxOf(this.state) !== "none") throw new Error(sandboxPullRequestRefused(sandboxOf(this.state)));
    if (this.state.context[DELIVERY_KEY] !== undefined || prUrlOf(this.state)) return false;
    const skip = (why: string) => {
      this.log({ kind: "info", text: `pull_request=true: not delivered, ${why}` });
      return false;
    };
    if ((this.state.versions?.length ?? 0) > 0) return skip("runs with versions are merged with m");
    const last = this.state.history.at(-1);
    if (last?.status === "failed") return skip(`the run reached the exit after the failed stage ${last.nodeId}`);
    if (this.options.hasChanges) {
      try {
        if (!(await this.options.hasChanges())) return skip(`the run has no changes against ${this.state.baseBranch}`);
      } catch (err) {
        // undecided: deliver; pr-create.sh refuses an empty branch anyway
        this.log({ kind: "info", text: `pull_request=true: could not check for changes (${(err as Error).message}), delivering` });
      }
    }
    return true;
  }

  /** Start the update afresh (also after a failed update); returns the node to go to */
  private prepareUpdate(): string {
    const house = this.workflow.update;
    if (!house) throw new Error("This run cannot be updated: lib/update.dot is missing or invalid");
    this.state.context[UPDATE_NODE_KEY] = house;
    this.state.context[UPDATE_BASE_KEY] = this.state.baseBranch;
    return this.restartAttached(house, `Updating with ${this.state.baseBranch}`);
  }

  /** Start the delivery afresh (also after a failed delivery); returns the node to go to */
  private prepareDelivery(how: "auto" | "manual"): string {
    const house = this.workflow.delivery;
    if (!house) throw new Error("This run cannot be delivered as a PR/MR: lib/deliver-pr.dot is missing or invalid");
    this.state.context[DELIVERY_KEY] = how;
    this.state.context[DELIVERY_NODE_KEY] = house;
    return this.restartAttached(house, how === "auto" ? "pull_request=true: delivering as PR/MR" : "Delivering as PR/MR");
  }

  /**
   * The delivery or update runs after the run's work and begins fresh each time: its visit counters
   * and thread sessions start over (the history stays), neither its house node nor the exit, which a
   * finished run has visited already, may run into max_node_visits, and the run's time budget and
   * soft stop do not apply. Returns the child's start.
   */
  private restartAttached(house: string, message: string): string {
    const prefix = `${house}/`;
    for (const id of Object.keys(this.state.visits)) {
      if (id === house || id.startsWith(prefix)) delete this.state.visits[id];
    }
    for (const key of Object.keys(this.state.threads ?? {})) {
      if (key.startsWith(prefix)) delete this.state.threads![key];
    }
    const exit = [...this.workflow.nodes.values()].find((n) => n.type === "exit" && !n.scope);
    if (exit) delete this.state.visits[exit.id];
    delete this.state.stopRequested;
    delete this.state.budgetMs;
    delete this.state.budgetBaseMs;
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.updateBudgetContext();
    delete this.state.error;
    delete this.state.finishedAt;
    delete this.state.pending;
    delete this.state.modelError;
    this.incoming = undefined;
    this.log({ kind: "info", text: message });
    this.changed();
    return this.workflow.subflows!.get(house)!.entry;
  }

  /**
   * Return a finished run with the person's notes: the notes become a stage of their own in the
   * history (stage type "note"), the visit counters start over and the run goes on at return_to,
   * or the first agent stage. A run with versions gets a fresh budget as long as its first one;
   * its versions stay. Returns the node to go to.
   */
  private prepareReturn(): string {
    const notes = this.options.returnNotes!;
    const target = returnTarget(this.workflow);
    if (!target) throw new Error("The workflow has no agent stage to return to");
    const now = this.now();
    // elapsed before the run starts again: the time it waited for the person does not count
    const elapsed = elapsedOf(this.state, now);
    const returns = this.state.history.filter((s) => s.type === "note").length;
    const stage: StageRecord = {
      nodeId: "return",
      type: "note",
      label: "Returned with notes",
      visit: returns + 1,
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      summary: `returned to ${target.id}`,
      notes,
    };
    this.state.history.push(stage);
    // the visits of the first round must not stop the second
    this.state.visits = {};
    this.state.verifyStarted = false;
    delete this.state.stopRequested;
    delete this.state.error;
    delete this.state.pending;
    delete this.state.modelError;
    delete this.state.finishedAt;
    // a run with versions gets a new time budget as long as its first one and keeps its versions
    if ((this.state.versions?.length ?? 0) > 0) {
      const graphBudget = parseDuration(str(this.workflow.attrs, "budget"));
      if (graphBudget !== undefined) this.state.budgetMs = graphBudget;
      if (this.state.budgetMs !== undefined) this.state.budgetBaseMs = elapsed;
    }
    // back in the workflow proper: an unfinished delivery or update is not continued from here
    delete this.state.context[DELIVERY_KEY];
    delete this.state.context[DELIVERY_NODE_KEY];
    delete this.state.context[UPDATE_NODE_KEY];
    delete this.state.context[UPDATE_BASE_KEY];
    this.updateBudgetContext();
    this.incoming = undefined;
    this.log({ kind: "info", text: `↩ returned to ${target.id} with notes from the person` });
    this.changed();
    return target.id;
  }

  /**
   * Preparation for resuming: the interrupted or failed node is executed again, its visit does
   * not count twice. The incoming edge (for fidelity/thread_id) is reconstructed from the history.
   */
  private prepareResume(nodeId: string): void {
    const visits = this.state.visits[nodeId] ?? 0;
    if (visits > 0) this.state.visits[nodeId] = visits - 1;
    const previous = [...this.state.history].reverse().find((s) => s.next === nodeId);
    if (previous) this.incoming = outgoing(this.workflow, previous.nodeId).find((e) => e.to === nodeId);

    // If a thread points at the cancelled or failed stage, reset it to its last one that ended:
    // the delta block then repeats what has happened since (pi may lose a cancelled message)
    const lastIndex = this.state.history.length - 1;
    for (const [key, info] of Object.entries(this.state.threads ?? {})) {
      if (info.lastIndex !== lastIndex) continue;
      let before = -1;
      for (let i = lastIndex - 1; i >= 0; i--) {
        const earlier = this.state.history[i]!;
        // an attempt repeated after a resume (same node and visit as the stage after it, no next)
        // says nothing new: skip it like a cancelled one, so the delta keeps what came before
        const next = this.state.history[i + 1];
        const repeated = next !== undefined && earlier.nodeId === next.nodeId && earlier.visit === next.visit && earlier.next === undefined;
        const n = this.workflow.nodes.get(earlier.nodeId);
        if (n && earlier.status !== "cancelled" && !repeated && this.threadKeyOf(n) === key) {
          before = i;
          break;
        }
      }
      info.lastIndex = before;
    }
    this.log({ kind: "info", text: `⟲ resumed at ${nodeId}` });
  }

  /** Thread of a node without edge overrides (for the history) */
  private threadKeyOf(node: WorkflowNode): string | undefined {
    if (node.type !== "agent") return undefined;
    const graph = graphAttrs(this.workflow, node);
    const fidelity = str(node.attrs, "fidelity") ?? str(graph, "default_fidelity") ?? "compact";
    if (fidelity !== "full") return undefined;
    return str(node.attrs, "thread_id") ?? str(graph, "default_thread") ?? runThread(node);
  }

  /** Template scope; nodes of the delivery and update also see the inputs their house node maps */
  private templateScope(withGoal = true, node?: WorkflowNode): TemplateScope {
    const vars = this.options.vars ?? {};
    const house = node && innermostHouse(node);
    const sub = house ? this.workflow.subflows?.get(house) : undefined;
    if (!sub) return { ...(withGoal ? { goal: this.state.goal } : {}), inputs: this.state.inputs, vars };
    const runScope = { inputs: this.state.inputs, vars, context: this.state.context };
    const inputs = { ...this.state.inputs };
    for (const [key, template] of Object.entries(sub.inputs)) inputs[key] = render(template, runScope);
    const goal = sub.goal !== undefined ? render(sub.goal, { inputs, vars }) : this.state.goal;
    return { ...(withGoal ? { goal } : {}), inputs, vars };
  }

  // ---------------------------------------------------------------- Delivery and update

  /** Start of the delivery or update (see restartAttached) */
  private enterSubflow(node: WorkflowNode): NodeResult {
    const houseId = innermostHouse(node)!;
    const name = this.workflow.subflows?.get(houseId)?.name ?? houseId;
    this.log({ kind: "info", text: `↳ ${name} (${houseId})` });
    return { outcome: { status: "succeeded" }, summary: name };
  }

  /** House node after its child: like a run, the child fails if it reached its exit over a failed stage */
  private finishSubflow(node: WorkflowNode): NodeResult {
    const name = this.workflow.subflows?.get(node.id)?.name ?? node.id;
    const last = [...this.state.history].reverse().find((st) => st.nodeId.startsWith(`${node.id}/`));
    if (last?.status === "failed") {
      const reason = `ended after failed ${last.nodeId}${last.summary ? `: ${last.summary}` : ""}`;
      return { outcome: { status: "failed", failureReason: reason }, summary: `${name} ✗ ${reason}` };
    }
    return { outcome: { status: "succeeded" }, summary: `${name} ✓` };
  }

  /** Error text if entering `node` for the `visits`-th time exceeds its visit limit */
  private visitLimitError(node: WorkflowNode, visits: number): string | undefined {
    const limit = int(node.attrs, "max_visits") ?? int(graphAttrs(this.workflow, node), "max_node_visits") ?? 0;
    if (limit <= 0 || visits <= limit) return undefined;
    const source = int(node.attrs, "max_visits") !== undefined ? "node" : "graph";
    const last = [...this.state.history].reverse().find((stage) => stage.nodeId === node.id);
    const failed = last?.status === "failed" && last.error ? `; the last visit failed: ${last.error}` : "";
    return `Node "${node.id}" visited ${visits - 1}× (${source} limit ${limit}); the run is stuck in a loop${failed}`;
  }

  private enterNode(node: WorkflowNode): void {
    const visits = (this.state.visits[node.id] ?? 0) + 1;
    const over = this.visitLimitError(node, visits);
    if (over) throw new Error(over);
    this.state.visits[node.id] = visits;
    this.state.currentNode = node.id;
    this.state.currentType = node.type;
    const phase = str(node.attrs, "phase");
    if (phase !== undefined && PHASES.has(phase)) this.state.currentPhase = phase as Phase;
    else delete this.state.currentPhase;
    this.state.context.current_node = node.id;
    this.state.context["internal.node_visit_count"] = visits;
    this.updateBudgetContext();
    // Verify phase: explicitly via phase="verify", otherwise from the first command node
    if (this.state.currentPhase ? this.state.currentPhase === "verify" : node.type === "command") this.state.verifyStarted = true;
  }

  private beginStage(node: WorkflowNode): StageRecord {
    this.refusedHosts.clear();
    const stage: StageRecord = {
      nodeId: node.id,
      type: node.type,
      label: node.label,
      visit: this.state.visits[node.id] ?? 1,
      status: "running",
      startedAt: Date.now(),
    };
    this.state.history.push(stage);
    this.changed();
    return stage;
  }

  private finishStage(stage: StageRecord, status: StageRecord["status"]): void {
    stage.status = status;
    stage.endedAt = Date.now();
    this.changed();
  }

  private markRunningStage(status: StageRecord["status"], error?: string): void {
    const stage = this.state.history.at(-1);
    if (stage && (stage.status === "running" || stage.status === "waiting")) {
      stage.status = status;
      stage.endedAt = Date.now();
      if (error) stage.error = error;
    }
    delete this.state.pending;
  }

  /** Update budget, version and stop values in the context (for conditions) */
  private updateBudgetContext(): void {
    const ctx = this.state.context;
    const elapsed = this.elapsedMs();
    ctx["internal.elapsed_min"] = Math.round((elapsed / 60_000) * 10) / 10;
    const remaining = remainingOf(this.state, this.now());
    if (remaining === undefined) {
      delete ctx["internal.remaining_min"];
      ctx["internal.budget_exhausted"] = false;
    } else {
      ctx["internal.remaining_min"] = Math.round((remaining / 60_000) * 10) / 10;
      ctx["internal.budget_exhausted"] = remaining === 0;
    }
    ctx["internal.stop_requested"] = this.state.stopRequested === true;
    ctx["internal.version_count"] = this.state.versions?.length ?? 0;
  }

  /** budget_steer: notify once when the budget runs out during an LLM stage */
  private budgetTick(): void {
    this.updateBudgetContext();
    if (this.budgetSteered || !this.activeSession) return;
    if (remainingOf(this.state, this.now()) !== 0) return;
    this.budgetSteered = true;
    this.log({ kind: "info", text: "Time budget used up, notifying the agent" });
    void this.activeSession.steer("The time budget is used up. Finish the current work cleanly in a runnable state and do not start anything new.").catch(() => {});
  }

  /**
   * Publish a version (node with version=true after success): commit changes and
   * tag HEAD as run/<id>/v<n>. No tag is created if nothing changed since the last version.
   */
  private async publishVersion(node: WorkflowNode, stage: StageRecord): Promise<void> {
    if (!this.executors.tag || !this.executors.head) {
      this.log({ kind: "info", text: `${node.id}: versions are not tagged without git` });
      return;
    }
    const versions = (this.state.versions ??= []);
    const n = versions.length + 1;
    try {
      await this.executors.checkpoint?.(this.state.worktree, `agent-fab(${this.state.id}): v${n}`);
      const head = await this.executors.head(this.state.worktree);
      const last = versions.at(-1);
      if (last && last.commit === head) {
        this.log({ kind: "info", text: `No change since v${last.n}, no new version` });
        return;
      }
      const tag = `run/${this.state.id}/v${n}`;
      const commit = await this.executors.tag(this.state.worktree, tag, `${this.state.title} – v${n} (${this.state.workflowName}, ${node.id})`);
      versions.push({ n, tag, commit, nodeId: node.id, at: this.now(), elapsedMs: this.elapsedMs() });
      this.state.context.version = n;
      stage.summary = stage.summary ? `${stage.summary} · v${n}` : `v${n}`;
      this.log({ kind: "info", text: `★ Version v${n} published (${tag}, ${commit.slice(0, 7)})` });
    } catch (err) {
      this.log({ kind: "error", text: `Version v${n} could not be tagged: ${(err as Error).message}` });
    }
  }

  private finish(status: RunState["status"]): void {
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.state.activeMs = this.elapsedMs();
    delete this.state.activeSince;
    this.state.status = status;
    this.state.finishedAt = Date.now();
    delete this.state.pending;
    if (status !== "failed") delete this.state.modelError;
    this.changed();
  }

  /** Unmet goal gate of the workflow (the delivery and update have none of their own) */
  private unmetGoalGate(): string | undefined {
    for (const node of this.workflow.nodes.values()) {
      if (!bool(node.attrs, "goal_gate") || node.scope) continue;
      const last = [...this.state.history].reverse().find((s) => s.nodeId === node.id);
      if (!last || (last.status !== "succeeded" && last.status !== "partially_succeeded")) return node.id;
    }
    return undefined;
  }

  private maxAttempts(node: WorkflowNode): number {
    const preset = str(node.attrs, "retry_policy");
    if (preset && RETRY_PRESETS[preset] !== undefined) return RETRY_PRESETS[preset]!;
    const retries = int(node.attrs, "max_retries") ?? int(graphAttrs(this.workflow, node), "default_max_retries") ?? 0;
    return Math.max(0, retries) + 1;
  }

  /** Retries a node only on execution errors (process crashed etc.), not on outcome=failed */
  private async executeWithRetries(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const attempts = this.maxAttempts(node);
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      stage.attempts = attempt;
      try {
        return await this.executeNode(node, stage);
      } catch (err) {
        if (err instanceof CancelledError || this.cancelled) throw new CancelledError();
        if (err instanceof SetupError) throw err;
        lastError = err as Error;
        this.log({ kind: "error", text: `${node.id}: ${lastError.message}${attempt < attempts ? " – retrying" : ""}` });
        if (attempt < attempts) await new Promise((r) => setTimeout(r, Math.min(5000, 500 * 2 ** (attempt - 1))));
      }
    }
    // A failing model call would fail every following agent stage the same way: stop the run
    // with the real cause instead of routing on until a visit limit hides it.
    if (lastError instanceof ModelError) throw lastError;
    const status: Outcome = bool(node.attrs, "allow_partial") ? "partially_succeeded" : "failed";
    stage.error = lastError?.message;
    return { outcome: { status, failureReason: lastError?.message ?? "unknown error" }, summary: "error" };
  }

  private async executeNode(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    switch (node.type) {
      case "start":
        if (node.scope) return this.enterSubflow(node);
        return { outcome: { status: "succeeded" } };
      case "stack.manager_loop":
        return this.finishSubflow(node);
      case "conditional": {
        // Fabro interpretation: conditions on the diamond see the outcome of the previous stage.
        const prev = this.state.context.outcome;
        const preferred = this.state.context.preferred_label;
        return {
          outcome: {
            status: (typeof prev === "string" ? prev : "succeeded") as Outcome,
            ...(typeof preferred === "string" ? { preferredLabel: preferred } : {}),
          },
        };
      }
      case "command":
        return this.executeCommand(node);
      case "human":
        return this.executeHuman(node, stage);
      case "agent":
      case "prompt":
        return this.executeLlm(node, stage);
      default:
        throw new Error(`Node type "${node.type}" is not supported`);
    }
  }

  // ---------------------------------------------------------------- Command

  private async executeCommand(node: WorkflowNode): Promise<NodeResult> {
    if (this.cancelled) throw new CancelledError();
    const language = str(node.attrs, "language") === "python" ? "python" : "shell";
    const script = render(str(node.attrs, "script") ?? "", this.templateScope(true, node), language === "python" ? pythonQuote : shellQuote);
    this.log({ kind: "command", text: `$ ${script}` });
    this.commandAbort = new AbortController();
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const pending = this.executors.runCommand({
      cwd: this.state.worktree,
      script,
      language,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      env: this.runEnv(),
      signal: this.commandAbort.signal,
      onOutput: (chunk) => this.log({ kind: "command", text: chunk, append: true }),
      onRefusedHost: (host, port) => this.reportRefusedHost(host, port),
    });
    this.activeCommand = pending;
    let result: Awaited<typeof pending>;
    try {
      result = await pending;
    } finally {
      if (this.activeCommand === pending) this.activeCommand = undefined;
    }
    this.commandAbort = undefined;
    if (this.cancelled) throw new CancelledError();

    const output = result.output.length > MAX_CONTEXT_OUTPUT ? result.output.slice(-MAX_CONTEXT_OUTPUT) : result.output;
    const context: Record<string, unknown> = { "command.output": output, last_stage: node.id };
    await this.checkpoint(node);
    if (this.cancelled) throw new CancelledError();

    if (result.timedOut) {
      return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context };
    }
    if (result.exitCode !== 0) {
      // A line "FAIL: …" (or "ERROR:", "Fehler:") in the output says more than the exit code
      const failText = failLine(result.output);
      const reason = failText ? `exit ${result.exitCode}: ${failText}` : `exit ${result.exitCode}`;
      const outcome: StageOutcome = { status: "failed", failureReason: reason };
      // A routing command may say where its failure should go, e.g. ci-wait.sh marks a red CI with
      // preferred_next_label "ci_red" so that only real CI failures reach fix_ci, not a logged-out
      // gh or a timeout. The exit code decides the outcome: it stays failed whatever the JSON says.
      if (str(node.attrs, "output_schema") === "routing") {
        const { directive } = extractDirective(result.output);
        if (directive) {
          Object.assign(context, directive.context_updates ?? {});
          if (directive.preferred_next_label) outcome.preferredLabel = directive.preferred_next_label;
          if (directive.suggested_next_ids) outcome.suggestedNextIds = directive.suggested_next_ids;
        }
      }
      return { outcome, summary: failText ?? `exit ${result.exitCode}`, context };
    }
    if (str(node.attrs, "output_schema") === "routing") {
      const { directive, error } = extractDirective(result.output);
      if (error || !directive) {
        return { outcome: { status: "failed", failureReason: error ?? "no routing directive in the output" }, summary: "routing missing", context };
      }
      Object.assign(context, directive.context_updates ?? {});
      return { outcome: this.outcomeFromDirective(directive), summary: "exit 0", context };
    }
    return { outcome: { status: "succeeded" }, summary: "exit 0", context };
  }

  // ---------------------------------------------------------------- Human gate

  private async executeHuman(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const gate = buildGate(this.workflow, node.id);
    const lastLlm = [...this.state.history].reverse().find((s) => s !== stage && (s.type === "agent" || s.type === "prompt"));
    const lastCmd = [...this.state.history].reverse().find((s) => s !== stage && s.type !== "human");
    let details: string | undefined;
    let detailsFormat: PendingQuestion["detailsFormat"];
    if (lastCmd?.type === "command") {
      details = String(this.state.context["command.output"] ?? "");
      detailsFormat = "text";
    } else if (lastLlm) {
      details = String(this.state.context[`response.${lastLlm.nodeId}`] ?? "");
      detailsFormat = "markdown";
    }

    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "gate",
      nodeId: node.id,
      title: gate.question,
      options: gate.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text, value: o.label })),
      freeform: gate.freeformTo !== undefined,
      createdAt: Date.now(),
      ...(details ? { details, ...(detailsFormat ? { detailsFormat } : {}) } : {}),
    };

    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const answer = await this.ask(question, stage, timeoutMs);
    const ctx: Record<string, unknown> = {};
    const prefix = `human.gate.${node.id}`;
    ctx[`${prefix}.question`] = gate.question;

    if (answer === "timeout") {
      const fallback = str(node.attrs, "human.default_choice");
      if (fallback) {
        ctx["human.gate.selected"] = "timeout";
        return { outcome: { status: "succeeded", suggestedNextIds: [fallback] }, summary: `Timeout → ${fallback}`, context: ctx };
      }
      return { outcome: { status: "failed", failureReason: "No answer (timeout)" }, summary: "Timeout", context: ctx };
    }
    if (answer.cancelled) {
      return { outcome: { status: "failed", failureReason: "Gate cancelled" }, summary: "cancelled", context: ctx };
    }

    const note = answer.text?.trim();
    const option = answer.value !== undefined
      ? gate.options.find((o) => o.label === answer.value)
      : note ? matchOption(gate, note) : undefined;

    if (option) {
      ctx["human.gate.selected"] = option.key ?? option.text;
      ctx["human.gate.label"] = option.label;
      ctx[`${prefix}.label`] = option.label;
      ctx[`${prefix}.answer`] = option.label;
      if (note && answer.value !== undefined) {
        ctx["human.gate.text"] = note;
        ctx[`${prefix}.answer`] = `${option.label}: ${note}`;
      }
      return {
        outcome: { status: "succeeded", preferredLabel: option.label },
        summary: note && answer.value !== undefined ? `${option.label} – "${note}"` : option.label,
        context: ctx,
      };
    }
    if (note && gate.freeformTo) {
      ctx["human.gate.selected"] = "freeform";
      ctx["human.gate.text"] = note;
      ctx[`${prefix}.answer`] = note;
      return { outcome: { status: "succeeded", suggestedNextIds: [gate.freeformTo] }, summary: `"${note}"`, context: ctx };
    }
    return { outcome: { status: "failed", failureReason: "Answer matches no option" }, summary: "invalid answer", context: ctx };
  }

  private async ask(question: PendingQuestion, stage: StageRecord, timeoutMs?: number): Promise<QuestionAnswer | "timeout"> {
    if (this.cancelled) throw new CancelledError();
    const d = deferred<QuestionAnswer>();
    this.pendingAnswer = d;
    this.state.pending = question;
    this.state.status = "waiting";
    const prevStatus = stage.status;
    stage.status = "waiting";
    this.changed();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = timeoutMs
        ? new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
          })
        : undefined;
      return await (timeout ? Promise.race([d.promise, timeout]) : d.promise);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.pendingAnswer === d) this.pendingAnswer = undefined;
      if (this.state.pending?.id === question.id) delete this.state.pending;
      if (!this.cancelled) {
        this.state.status = "running";
        stage.status = prevStatus === "waiting" ? "running" : prevStatus;
      }
      this.changed();
    }
  }

  /** Dialogs of the agent (pi: of pi extensions; select/confirm/input/editor) show up as a question on the board */
  private async handleUiRequest(nodeId: string, stage: StageRecord, request: UiRequest, agent?: string): Promise<UiResponse> {
    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "extension",
      ...(agent ? { agent } : {}),
      nodeId,
      title: request.title,
      ...(request.message ? { message: request.message } : {}),
      ...(request.prefill ? { details: request.prefill } : {}),
      options:
        request.method === "select"
          ? (request.options ?? []).map((o) => ({ text: o, value: o }))
          : request.method === "confirm"
            ? [{ key: "Y", text: "Yes", value: "yes" }, { key: "N", text: "No", value: "no" }]
            : [],
      freeform: request.method === "input" || request.method === "editor",
      method: request.method,
      createdAt: Date.now(),
    };
    try {
      const answer = await this.ask(question, stage);
      if (answer === "timeout" || answer.cancelled) return { cancelled: true };
      if (request.method === "confirm") return { confirmed: answer.value === "yes" || answer.confirmed === true };
      if (request.method === "select") return answer.value !== undefined ? { value: answer.value } : { cancelled: true };
      return { value: answer.text ?? "" };
    } catch {
      return { cancelled: true };
    }
  }

  // ---------------------------------------------------------------- LLM (agent / prompt)

  private resolveModel(node: WorkflowNode): { model?: string; provider?: string; thinking?: string } {
    // Nodes of the delivery and update use only their own stylesheet (applied at load time), never the run's
    const style = node.scope ? {} : resolveStyle(this.stylesheet, { id: node.id, shape: node.shape, classes: node.classes });
    const model = str(node.attrs, "model") ?? style.model;
    const provider = str(node.attrs, "provider") ?? style.provider;
    const effort = str(node.attrs, "reasoning_effort") ?? style.reasoning_effort;
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(effort ? { thinking: effort } : {}),
    };
  }

  private async executeLlm(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    if (this.cancelled) throw new CancelledError();
    const kind = node.type === "prompt" ? "prompt" : "agent";
    const graph = graphAttrs(this.workflow, node);
    const fidelity = this.incoming?.fidelity ?? str(node.attrs, "fidelity") ?? str(graph, "default_fidelity") ?? "compact";
    const threadId = this.incoming?.threadId ?? str(node.attrs, "thread_id") ?? str(graph, "default_thread");
    // fidelity=full continues the session; without thread_id that is the shared run thread.
    // Prompt nodes always run in a separate session without tools.
    const threadKey = kind === "agent" && fidelity === "full" ? (threadId ?? runThread(node)) : undefined;
    const modelInfo = this.resolveModel(node);
    const agent = agentOf(node.attrs, graph) ?? this.executors.defaultAgent;
    this.state.context["internal.fidelity"] = fidelity;
    if (threadKey) this.state.context["internal.thread_id"] = threadKey;

    const existing = threadKey ? this.threads.get(threadKey) : undefined;
    const saved = threadKey ? this.state.threads?.[threadKey] : undefined;
    const stageIndex = this.state.history.indexOf(stage);

    // After a restart: reopen the saved thread session
    const savedResume = saved?.resume;
    const resumeToken = !existing && savedResume ? savedResume : undefined;
    const statsKey = threadKey ?? `${node.id}#${stage.visit}`;
    let session: LlmSession | undefined;
    let limit: ReturnType<WorkflowRunner["limitStage"]> | undefined;
    let model: string | undefined;

    // The model the agent really uses: its report as provider/model, else the workflow's model
    // (an agent that does not tell its model keeps the old behavior). Never feed a recorded model
    // back into the session: a default stays the agent's choice on resume, return and retry.
    const syncModel = (): string | undefined => {
      if (!session) return undefined;
      const actual = session.model ?? modelInfo.model;
      if (actual === undefined) return undefined;
      let changed = false;
      if (stage.model !== actual) {
        stage.model = actual;
        changed = true;
      }
      if (this.state.model !== actual) {
        this.state.model = actual;
        changed = true;
      }
      if (changed) this.changed();
      return actual;
    };

    try {
      let opened: LlmSession;
      if (existing) {
        opened = existing;
      } else {
        const raw = Promise.resolve().then(() =>
          this.executors.openSession({
            runId: this.state.id,
            nodeId: node.id,
            kind,
            ...(agent ? { agent } : {}),
            attrs: { node: node.attrs, graph },
            cwd: this.state.worktree,
            ...modelInfo,
            ...(resumeToken ? { resume: resumeToken, ...(saved?.stats ? { used: saved.stats } : {}) } : {}),
            env: this.runEnv(),
            sessionName: `agent-fab · ${this.state.title} · ${threadKey ?? node.id}`,
            onRefusedHost: (host, port) => this.reportRefusedHost(host, port),
            onLog: (entry) => this.log(entry),
            onStats: (stats) => this.updateStats(statsKey, stats),
            onUiRequest: (request) => this.handleUiRequest(this.state.currentNode ?? node.id, this.state.history.at(-1) ?? stage, request, agent),
          }),
        );
        const tracked = raw.then(async (session) => {
          if (this.cancelled) {
            await this.closeSession(session);
            throw new CancelledError();
          }
          return session;
        });
        this.pendingOpens.add(tracked);
        try {
          opened = await tracked;
        } finally {
          this.pendingOpens.delete(tracked);
        }
      }
      session = opened;
      this.activeSession = opened;
      if (this.cancelled) throw new CancelledError();
      const continued = existing !== undefined || (resumeToken !== undefined && opened.resumed === true);
      if (resumeToken) {
        this.log({ kind: "info", text: continued ? `Session of thread ${threadKey} resumed` : `Session of thread ${threadKey} not found, new session with summary` });
      }
      // a new session under a key used before (a retry, a thread that starts over): it counts from 0
      if (!continued) this.retireStats(statsKey);
      if (threadKey && !existing) {
        this.threads.set(threadKey, opened);
        this.state.threads ??= {};
        this.state.threads[threadKey] = {
          ...(opened.resume ? { resume: opened.resume } : {}),
          lastIndex: saved?.lastIndex ?? stageIndex,
          ...(continued && saved?.stats ? { stats: saved.stats } : {}),
        };
      }

      try {
        await opened.refreshModel?.();
      } catch {
        // an agent that cannot report its model keeps what it had; the workflow's model still applies
      }
      if (this.cancelled) throw new CancelledError();
      model = syncModel();

      let promptText = render(str(node.attrs, "prompt") ?? "", this.templateScope(true, node));
      const usesVersions = [...this.workflow.nodes.values()].some((n) => bool(n.attrs, "version"));
      const status = budgetStatus(this.state, this.elapsedMs(), usesVersions);
      const head: string[] = [];
      if (!continued) {
        // new session; after a lost thread session, as in Fabro, with a detailed summary
        const house = innermostHouse(node);
        const sub = house ? { name: this.workflow.subflows?.get(house)?.name ?? house, goal: this.templateScope(true, node).goal ?? this.state.goal } : undefined;
        const since = saved && saved.lastIndex >= 0 ? saved.lastIndex + 1 : undefined;
        head.push(buildPreamble(this.state, resumeToken ? "summary:high" : fidelity, sub, since));
      } else {
        // everything since this thread's last stage (also across a restart)
        const delta = buildDelta(this.state, (saved?.lastIndex ?? stageIndex) + 1, stageIndex);
        if (delta) head.push(delta);
      }
      if (status) head.push(status);
      promptText = `${head.length ? `${head.join("\n\n")}\n\n---\n\n` : ""}## Task: ${node.label}\n${promptText}`;
      if (threadKey && this.state.threads?.[threadKey]) this.state.threads[threadKey]!.lastIndex = stageIndex;
      const wantsRouting = str(node.attrs, "output_schema") === "routing";
      if (wantsRouting) {
        const edges = outgoing(this.workflow, node.id);
        promptText += `\n\n${routingContract(edges.map((e) => e.label).filter((l): l is string => !!l), [...new Set(edges.map((e) => e.to))])}`;
      }

      this.activeSession = opened;
      if (agent) this.state.agent = agent;
      // In a thread, the settings of the node that opened the session apply
      const resourceText = existing ? "" : (opened.settings ?? "");
      this.log({
        kind: "info",
        text: `▶ ${node.id} (${kind}${agent && agent !== this.executors.defaultAgent ? ` · ${agent}` : ""}${model ? ` · ${model}` : ""}${threadKey ? ` · thread ${threadKey}` : ""}${resourceText ? ` · ${resourceText}` : ""})`,
      });
      const stageLimit = this.limitStage(node, opened);
      limit = stageLimit;
      const timedOut = async (): Promise<NodeResult> => {
        if (stageLimit.hangs) {
          // an agent that does not stop would block its thread: the next stage of it opens a new session
          if (threadKey) this.threads.delete(threadKey);
          const closing = this.closeSession(opened);
          let timer: NodeJS.Timeout | undefined;
          try {
            // wait for the forced stop long enough to escalate to SIGKILL; a close that never
            // resolves must not keep the stage from ending forever
            await Promise.race([closing, new Promise<void>((resolve) => (timer = setTimeout(resolve, FORCED_CLOSE_WAIT_MS)))]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (this.cancelled) throw new CancelledError();
        // what it did so far stays, for the checks or the next stage
        if (kind === "agent") await this.checkpoint(node);
        if (this.cancelled) throw new CancelledError();
        model = syncModel();
        return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context: { last_stage: node.id }, ...(model ? { model } : {}) };
      };
      let result = await stageLimit.prompt(promptText);
      model = syncModel();
      if (stageLimit.expired && !this.cancelled) return await timedOut();
      if (result.aborted || this.cancelled) throw new CancelledError();

      let { directive, error, invalid } = extractDirective(result.text);
      const retries = Math.max(0, int(node.attrs, "output_retries") ?? 2);
      for (let k = 0; wantsRouting && (!directive || error) && k < retries; k++) {
        const why = error ?? invalid;
        this.log({ kind: "info", text: `Routing JSON missing or invalid${why ? ` (${why})` : ""}, correction ${k + 1}/${retries}` });
        result = await stageLimit.prompt(
          `Your response contains no valid routing JSON${why ? ` (${why})` : ""}. Reply now with only the JSON object.`,
        );
        model = syncModel();
        if (stageLimit.expired && !this.cancelled) return await timedOut();
        if (result.aborted || this.cancelled) throw new CancelledError();
        ({ directive, error, invalid } = extractDirective(result.text));
      }

      const context: Record<string, unknown> = {
        last_stage: node.id,
        last_response: result.text.slice(0, 200),
        [`response.${node.id}`]: result.text,
      };
      if (kind === "agent") await this.checkpoint(node);
      if (this.cancelled) throw new CancelledError();

      if (wantsRouting && (!directive || error)) {
        model = syncModel();
        return {
          outcome: { status: "failed", failureReason: error ?? (invalid ? `routing JSON invalid: ${invalid}` : "no routing directive") },
          summary: "routing missing",
          context,
          ...(model ? { model } : {}),
        };
      }
      Object.assign(context, directive?.context_updates ?? {});
      const outcome = directive ? this.outcomeFromDirective(directive) : { status: "succeeded" as Outcome };
      const summaryParts = [outcome.status !== "succeeded" ? outcome.status : "", outcome.preferredLabel ?? ""].filter(Boolean);
      model = syncModel();
      return {
        outcome,
        ...(summaryParts.length ? { summary: summaryParts.join(" · ") } : {}),
        context,
        ...(model ? { model } : {}),
      };
    } finally {
      syncModel();
      limit?.clear();
      this.activeSession = undefined;
      if (session) {
        const registered = threadKey !== undefined && this.threads.get(threadKey) === session;
        if (!threadKey || !registered) {
          const closed = this.closeSession(session);
          // closing one that hangs may hang, too
          if (!limit?.hangs) await closed;
        }
      }
    }
  }

  /**
   * The timeout of an agent stage (attribute timeout): cancels the agent when its time is up, and
   * stops waiting for one that does not react. The time an open question waits for the person does
   * not count, nor does the time the computer sleeps (a tick that comes late counts as a few).
   */
  private limitStage(node: WorkflowNode, session: LlmSession) {
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const graceMs = this.options.abortGraceMs ?? 30_000;
    const gaveUp = deferred<LlmResult>();
    let grace: NodeJS.Timeout | undefined;
    let used = 0;
    let last = Date.now();
    const tickMs = Math.max(5, Math.min(1000, (timeoutMs ?? 0) / 10));
    const limit = {
      expired: false,
      hangs: false,
      prompt: async (text: string): Promise<LlmResult> => {
        const running = session.prompt(text);
        running.catch(() => {});
        try {
          return await Promise.race([running, gaveUp.promise]);
        } catch (err) {
          // an agent may end with an error when it is cancelled; the timeout is the cause
          if (limit.expired) return { text: "", aborted: true };
          throw err;
        }
      },
      clear: () => {
        clearInterval(ticker);
        if (grace) clearTimeout(grace);
      },
    };
    const ticker = timeoutMs
      ? setInterval(() => {
          const now = Date.now();
          if (!this.state.pending) used += Math.min(now - last, tickMs * 5);
          last = now;
          if (used < timeoutMs) return;
          clearInterval(ticker);
          limit.expired = true;
          this.log({ kind: "error", text: `${node.id}: timeout after ${str(node.attrs, "timeout")}, cancelling the agent` });
          grace = setTimeout(() => {
            limit.hangs = true;
            this.log({ kind: "error", text: `${node.id}: the agent did not stop, going on without it` });
            // stop the process tree of an agent that does not react to abort; timedOut waits for it
            void this.closeSession(session);
            gaveUp.resolve({ text: "", aborted: true });
          }, graceMs);
          grace.unref?.();
          void session.abort().catch(() => {});
        }, tickMs)
      : undefined;
    // like the budget's timer: it does not keep the process alive
    ticker?.unref?.();
    return limit;
  }

  private outcomeFromDirective(directive: RoutingDirective): StageOutcome {
    return {
      status: directive.outcome ?? "succeeded",
      ...(directive.preferred_next_label ? { preferredLabel: directive.preferred_next_label } : {}),
      ...(directive.suggested_next_ids ? { suggestedNextIds: directive.suggested_next_ids } : {}),
      ...(directive.failure_reason ? { failureReason: directive.failure_reason } : {}),
    };
  }

  // ---------------------------------------------------------------- Helpers

  /** Environment for commands and agents: run, title, branch and base branch (e.g. for git diff "$AGENT_FAB_BASE_BRANCH"...HEAD) */
  private runEnv(): Record<string, string> {
    return fabVars({ RUN_ID: this.state.id, TITLE: this.state.title, BRANCH: this.state.branch, BASE_BRANCH: this.state.baseBranch });
  }

  /** HEAD of the worktree around a stage that can change files; undefined for others and without git */
  private async headOf(node: WorkflowNode): Promise<string | undefined> {
    const changesFiles = node.type === "agent" || node.type === "prompt" || node.type === "command";
    // a new run asks nobody before its box is open: it may not be able to work there (SetupError)
    const opensBox = node.type === "human" && !this.resuming && !this.returning;
    if (!this.executors.head || !(changesFiles || opensBox)) return undefined;
    try {
      const head = await this.executors.head(this.state.worktree);
      return changesFiles ? head : undefined;
    } catch (err) {
      if (err instanceof SetupError) throw err;
      return undefined;
    }
  }

  private async checkpoint(node: WorkflowNode): Promise<void> {
    if (!this.executors.checkpoint) return;
    try {
      const committed = await this.executors.checkpoint(this.state.worktree, `agent-fab(${this.state.id}): ${node.id} #${this.state.visits[node.id] ?? 1}`);
      if (committed) this.log({ kind: "info", text: `Checkpoint committed after ${node.id}` });
    } catch (err) {
      this.log({ kind: "error", text: `Checkpoint failed: ${(err as Error).message}` });
    }
  }

  private retireStats(key: string): void {
    const stats = this.sessionStats.get(key);
    if (!stats) return;
    this.earlierStats.tokens += stats.tokens;
    this.earlierStats.cost += stats.cost;
    this.sessionStats.delete(key);
  }

  private updateStats(key: string, stats: RunStats): void {
    this.sessionStats.set(key, stats);
    const thread = this.state.threads?.[key];
    if (thread) thread.stats = stats;
    let { tokens, cost } = this.earlierStats;
    for (const s of this.sessionStats.values()) {
      tokens += s.tokens;
      cost += s.cost;
    }
    this.state.stats = { tokens, cost };
    this.changed();
  }

  private async closeAllSessions(): Promise<void> {
    const sessions = [...this.threads.values()];
    this.threads.clear();
    await Promise.all(sessions.map((s) => this.closeSession(s)));
  }

  /** Name a host the sandbox refused once per stage, so the person knows what to allow */
  private reportRefusedHost(host: string, port: number): void {
    const key = refusedHostKey(host, port);
    if (this.refusedHosts.has(key)) return;
    this.refusedHosts.add(key);
    this.log({ kind: "info", text: `Sandbox: ${sandboxOf(this.state)} refused host ${key}` });
  }

  private log(entry: Omit<LogEntry, "t" | "nodeId">): void {
    this.options.onLog?.({ t: Date.now(), nodeId: this.state.currentNode ?? "", ...entry });
  }

  private changed(): void {
    this.state.updatedAt = Date.now();
    this.options.onChange?.(this.state);
  }
}
