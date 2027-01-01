// The ticket autopilot. A pass works through the ready tickets of one feature (a folder under
// .scratch), one after another, in number order: each ticket runs its workflow (implement-ticket,
// or the one its Workflow: line names) on a collection branch auto/<feature>-<date>, and a run that
// succeeds (its ticket is resolved) is merged into that branch, so the next ticket builds on it.
// The repo's checkout and its branch are not touched; what the pass did is taken over (or not) by
// hand afterwards.
//
// A run that fails on a model error, or lost its box and could not go on by itself, is retried (5, 15,
// 30 and then every 60 minutes, until its deadline); the pass halts at the first run that fails
// otherwise, is cancelled, cannot be merged or ends without resolving its ticket, and skips nothing
// it could have done: tickets that are not ready-for-agent, not committed, name a workflow there is
// not, or are blocked by such a ticket are skipped and listed. A run that asks a question waits for
// the person, as any run does. It ends after maxTickets merged tickets or once its time is up (a running ticket may finish).
// One pass runs at a time; its state is saved in .board/auto/<id>.json.

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatDuration } from "../duration.ts";
import { workedMs } from "../engine/runner.ts";
import { resumableStatus, sandboxOf } from "../engine/state.ts";
import type { RunState, RunStats } from "../engine/types.ts";
import * as gitOps from "../exec/git.ts";
import { runShell } from "../exec/local.ts";
import { writeFileAtomic } from "./atomic.ts";
import { type Ticket, isDone, loadTickets, parseTicket, runForTicket } from "./backlog.ts";
import { BOARD_DIR, BUNDLED_WORKFLOWS, type RunManager } from "./manager.ts";
import { closedAs, readSavedRun } from "./saved-runs.ts";
import { workflowOf, workflowProblem } from "./ticket-workflow.ts";

export const AUTO_DIR = "auto";
export const DEFAULT_MAX_TICKETS = 10;
export const DEFAULT_HOURS = 8;

/** Minutes to wait before the next try after 1, 2, 3, 4+ failed tries in a row */
export const RETRY_WAITS_MIN = [5, 15, 30, 60] as const;

/** How long to wait before the next try after `failures` failed tries in a row */
export function retryWaitMs(failures: number): number {
  const i = Math.min(Math.max(failures, 1), RETRY_WAITS_MIN.length) - 1;
  return RETRY_WAITS_MIN[i]! * 60_000;
}

/** Is this a run that stopped for a reason that may pass: a model error, or a box that was lost? */
const mayPass = (run: RunState) => resumableStatus(run) && (run.status === "failed" || run.lost === true);

/** What stopped such a run, for messages */
const stoppedBy = (run: RunState) => (run.lost ? "lost its box" : "failed on a model error");

/** Failed tries of the current node in a row, since the last stage that succeeded */
export function modelRetryFailures(run: RunState): number {
  const node = run.currentNode;
  let n = 0;
  for (let i = run.history.length - 1; i >= 0; i--) {
    const stage = run.history[i]!;
    if (stage.status === "succeeded" || stage.status === "partially_succeeded") break;
    // a stage has an error and is cancelled when its box was lost
    if ((stage.status === "failed" || (stage.status === "cancelled" && stage.error !== undefined)) && (node === undefined || stage.nodeId === node)) n++;
  }
  return Math.max(1, n);
}

/** A run waiting for its next try after a model error or the loss of its box */
export interface AutoRetry {
  /** What stopped the run */
  error: string;
  /** The run lost its box; otherwise it was a model error */
  lost?: boolean;
  /** When the next try starts (ms) */
  at: number;
  /** Failed tries in a row in this series */
  failures: number;
  /** The run's resumes when this wait began, to notice a resume by hand */
  resumes: number;
}

export type AutoStatus =
  /** A ticket's run is active, or the next one is about to start */
  | "running"
  /** Stopped at a problem: a run failed or could not be merged; auto_resume once it is solved */
  | "halted"
  /** Nothing left to do: no ready ticket, or a limit reached */
  | "finished"
  /** Stopped by the person (its active run was cancelled) */
  | "stopped"
  /** The daemon stopped while the pass ran */
  | "interrupted";

export interface AutoTicket {
  /** "<feature>/<NN>" */
  id: string;
  number: string;
  title: string;
  path: string;
  result: "running" | "merged" | "skipped" | "failed";
  run?: string;
  /** Why skipped or failed */
  reason?: string;
  /** The merge commit on the collection branch */
  commit?: string;
  /** When its run started and ended (ms; older passes have neither) */
  startedAt?: number;
  endedAt?: number;
  /** What its run used and how long it worked, once it ended (added from the saved run when an older pass is loaded) */
  stats?: RunStats;
  workedMs?: number;
}

/** What a pass keeps of a run that ended */
function usageOf(run: RunState): Pick<AutoTicket, "stats" | "workedMs"> {
  return { stats: { ...run.stats }, workedMs: workedMs(run, run.updatedAt ?? run.createdAt) };
}

/** How long a ticket of a pass took, once it ended: the time its run worked, else from the run's start to its end */
export function ticketTime(t: AutoTicket): number | undefined {
  if (t.workedMs !== undefined) return t.workedMs;
  return t.startedAt !== undefined && t.endedAt !== undefined ? t.endedAt - t.startedAt : undefined;
}

/** The mean time of the tickets a pass merged, for those it knows the time of */
export function meanTicketTime(p: AutoPass): number | undefined {
  const times = p.tickets.filter((t) => t.result === "merged").map(ticketTime).filter((ms) => ms !== undefined);
  return times.length > 0 ? times.reduce((a, b) => a + b, 0) / times.length : undefined;
}

/** What the runs of a pass's ended tickets used together */
export function passStats(p: AutoPass): RunStats {
  const sum = { tokens: 0, cost: 0 };
  for (const { stats } of p.tickets) {
    sum.tokens += stats?.tokens ?? 0;
    sum.cost += stats?.cost ?? 0;
  }
  return sum;
}

export interface AutoPass {
  id: string;
  feature: string;
  /** The collection branch, auto/<feature>-<date> */
  branch: string;
  /** The branch it was created from (checked out in the repo at the start) */
  from: string;
  maxTickets: number;
  /** No ticket starts after this (ms) */
  deadline: number;
  startedAt: number;
  endedAt?: number;
  status: AutoStatus;
  /** Why it halted, finished, stopped or was interrupted */
  reason?: string;
  /** The run of the ticket in progress */
  current?: string;
  /** Tickets started, merged, skipped or failed, in the order the pass met them */
  tickets: AutoTicket[];
  /** Taken over: the collection branch was merged into `from`, delivered as a PR/MR, or deleted; then it is gone locally */
  closed?: "merged" | "delivered" | "discarded";
  /** The pull/merge request it was delivered as */
  prUrl?: string;
  /** Chosen tickets (ids): the pass runs only these, by number; without, every ready ticket of the feature */
  only?: string[];
  /** Waiting to retry the current run after a model error or the loss of its box */
  retry?: AutoRetry;
}

/** Why a pass passes a ticket over, in short; `elsewhere`: merged in or requested by another pass, or no workflow can run it */
export type SkipKind = "elsewhere" | "not ready" | "not committed" | "blocked" | "own run";

/** A ticket a pass passes over, and why */
export interface Skipped {
  ticket: Ticket;
  reason: string;
  kind: SkipKind;
}

/** What a pass would do, before it starts: the tickets in the order they would run, and the others */
export interface AutoPreview {
  feature: string;
  /** The branch the collection branch would be made from */
  from: string;
  maxTickets: number;
  hours: number;
  /** Planned as if each ticket merges (a failure stops the pass earlier) */
  order: { id: string; number: string; title: string; workflow?: string }[];
  skipped: { id: string; number: string; title: string; reason: string; kind: SkipKind }[];
  /** Ready too, but the pass ends before them: the numbers of the tickets over maxTickets */
  beyond: string[];
  /** The open pass that merged no ticket: starting discards it first (see emptyPass) */
  replaces?: { id: string; branch: string };
  /** The chosen tickets (ids), if the pass runs only these */
  only?: string[];
}

/** What can be done with a pass once it started */
export type AutoAction = "stop" | "resume" | "merge" | "deliver" | "discard";

export interface AutoStartOptions {
  /** Default: the number of chosen tickets, else DEFAULT_MAX_TICKETS */
  maxTickets?: number;
  hours?: number;
  /** Run only these tickets of the feature (ids like calc/03, or numbers), by number */
  tickets?: string[];
}

/**
 * The next ticket of a feature to run, by number: open, ready-for-agent, committed, without a run
 * of its own, and every blocker done in the checkout or merged in this pass. Returns the tickets
 * it passed over on the way, with why. With `only`, the other tickets of the feature are not
 * considered at all, and one they block says so.
 */
export function chooseNextTicket(
  all: readonly Ticket[],
  feature: string,
  merged: ReadonlySet<string>,
  runs: readonly RunState[],
  /** Tickets merged in another pass or waiting in its request: why (see heldTickets) */
  held: ReadonlyMap<string, string> = new Map(),
  only?: ReadonlySet<string>,
): { next?: Ticket; skipped: Skipped[] } {
  const tickets = all
    .filter((t) => t.feature === feature && (!only || only.has(t.id)))
    .sort((a, b) => Number(a.number) - Number(b.number) || a.number.localeCompare(b.number));
  const skipped: Skipped[] = [];
  const skippedNumbers = new Set<string>();
  for (const t of tickets) {
    if (isDone(t) || merged.has(t.id)) continue;
    const skip = (kind: SkipKind, reason: string) => {
      skipped.push({ ticket: t, reason, kind });
      skippedNumbers.add(t.number);
    };
    const elsewhere = held.get(t.id);
    if (elsewhere) {
      skip("elsewhere", elsewhere);
      continue;
    }
    if (t.status !== "ready-for-agent") {
      skip("not ready", t.status ? `Status ${t.status}, not ready-for-agent` : "no Status, not ready-for-agent");
      continue;
    }
    if (t.uncommitted) {
      skip("not committed", "not committed: runs see only committed files");
      continue;
    }
    const open = t.openBlockers.filter((n) => !merged.has(`${feature}/${n}`));
    if (open.length > 0) {
      const passed = open.filter((n) => skippedNumbers.has(n));
      const outside = only ? open.filter((n) => !only.has(`${feature}/${n}`)) : [];
      skip(
        "blocked",
        outside.length > 0
          ? `blocked by ${open.join(", ")} (${outside.join(", ")} not in this pass)`
          : passed.length > 0
            ? `blocked by ${open.join(", ")} (skipped)`
            : `blocked by ${open.join(", ")}`,
      );
      continue;
    }
    const run = runForTicket(t, runs);
    if (run) {
      skip("own run", `has run ${run.id} (${run.status}) of its own`);
      continue;
    }
    return { next: t, skipped };
  }
  return { skipped };
}

/**
 * The tickets a pass would run, in order, assuming each one merges, up to maxTickets; and those
 * it would pass over, with why (as they stand after the planned ones). `inPass`: tickets a running
 * pass merged already, which count as done for the ones they block. `only`: the chosen tickets.
 */
export function planPass(
  all: readonly Ticket[],
  feature: string,
  runs: readonly RunState[],
  maxTickets: number,
  held: ReadonlyMap<string, string> = new Map(),
  inPass: Iterable<string> = [],
  only?: ReadonlySet<string>,
): { order: Ticket[]; skipped: Skipped[] } {
  const merged = new Set<string>(inPass);
  const order: Ticket[] = [];
  for (;;) {
    const { next, skipped } = chooseNextTicket(all, feature, merged, runs, held, only);
    if (!next || order.length >= maxTickets) return { order, skipped };
    order.push(next);
    merged.add(next.id);
  }
}

/**
 * The tickets a running pass will still take, in order, as far as its limit goes: planned as if
 * each merges, the running one included; [] for a pass that is not running
 */
export function passPlan(pass: AutoPass, all: readonly Ticket[], runs: readonly RunState[], held: ReadonlyMap<string, string> = new Map()): Ticket[] {
  if (pass.status !== "running") return [];
  const merged = pass.tickets.filter((t) => t.result === "merged").length;
  const left = pass.maxTickets - merged - (pass.current ? 1 : 0);
  if (left <= 0) return [];
  const inPass = pass.tickets.filter((t) => t.result === "merged" || t.result === "running").map((t) => t.id);
  return planPass(all, pass.feature, runs, left, held, inPass, pass.only ? new Set(pass.only) : undefined).order;
}

/**
 * Tickets a running pass will still take (see passPlan), and why they are not to be started by
 * hand: a run of their own would make the pass skip them and their dependents, and its branch,
 * made from the base, would conflict with the collection branch where both change the same files
 */
export function plannedTickets(passes: Iterable<AutoPass>, all: readonly Ticket[], runs: readonly RunState[], held: ReadonlyMap<string, string> = new Map()): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of passes) {
    for (const t of passPlan(p, all, runs, held)) {
      out.set(t.id, `planned in running autopilot pass ${p.id}, which runs it in turn: stop the pass (x on ${p.feature}, board_auto_stop) to start it by hand`);
    }
  }
  return out;
}

/** The passes worth showing: the open ones, and the last closed one if none is open (passes newest first) */
export function shownPasses(passes: readonly AutoPass[]): AutoPass[] {
  const open = passes.filter((p) => !p.closed);
  return open.length > 0 ? open : passes.slice(0, 1);
}

/** What a pass waits for, and why */
export const retryText = ({ lost, error }: AutoRetry) => `waiting ${lost ? "for the box" : "after a model error"}: ${error}`;

/** A pass as lines for board_status, agent-fab status and the board: head line, reason, one line per ticket */
export function formatPass(p: AutoPass): string[] {
  const n = (result: string) => p.tickets.filter((t) => t.result === result).length;
  const skipped = n("skipped");
  const state = p.closed === "merged" ? `merged into ${p.from}` : p.closed === "delivered" ? `delivered as ${p.prUrl}` : (p.closed ?? p.status);
  const lines = [`  pass ${p.id} ${p.feature}: ${state}, ${n("merged")} merged on ${p.branch}${skipped ? `, ${skipped} skipped` : ""}`];
  if (p.reason && !p.closed) lines.push(`    ${p.reason}`);
  if (p.only) lines.push(`    only ${p.only.map((id) => id.slice(id.lastIndexOf("/") + 1)).join(", ")}`);
  if (p.status === "running" && p.retry) {
    lines.push(`    ${retryText(p.retry)}; next try at ${new Date(p.retry.at).toLocaleTimeString()}`);
  }
  if (p.status === "running") lines.push(`    ends after ${p.maxTickets} ticket(s) or at ${new Date(p.deadline).toLocaleTimeString()}`);
  for (const t of p.tickets) {
    const took = ticketTime(t);
    const what = (t.result === "running" ? `running as #${t.run}` : t.reason ? `${t.result}: ${t.reason}` : t.result) + (took !== undefined ? ` in ${formatDuration(took)}` : "");
    lines.push(`    ${t.number} ${t.title}: ${what}`);
  }
  return lines;
}

/**
 * A pass that is open but merged no ticket and is not running: its branch holds nothing, so it
 * cannot conflict with a new pass, which discards it instead of waiting for it to be taken over.
 */
export function emptyPass(p: AutoPass): boolean {
  return !p.closed && p.status !== "running" && !p.tickets.some((t) => t.result === "merged");
}

/** How many skipped tickets describePlan tells the reasons of */
const MOST_SKIPPED = 10;

/** "48, 49, 50 and 12 more" */
export function someNumbers(numbers: readonly string[], most = 10): string {
  return numbers.length > most ? `${numbers.slice(0, most).join(", ")} and ${numbers.length - most} more` : numbers.join(", ");
}

/** The plan of a pass in words, for the confirmation before it starts in pi or opencode (the board: AutopilotDialog) */
export function describePlan(plan: AutoPreview): string[] {
  // a feature may have any number of tickets that are not ready, and this text does not scroll everywhere
  const skipped = plan.skipped.slice(0, MOST_SKIPPED).map((s) => `  ${s.number} ${s.title}: ${s.reason}`);
  if (plan.skipped.length > MOST_SKIPPED) skipped.push(`  and ${plan.skipped.length - MOST_SKIPPED} more`);
  return [
    `Autopilot over ${plan.feature}${plan.only ? `, only the ${plan.only.length} chosen ticket(s)` : ""}, one ticket after another (if each succeeds):`,
    ...plan.order.map((t) => `  ${t.number} ${t.title}${t.workflow ? ` · ${t.workflow}` : ""}`),
    ...(skipped.length ? ["Not run:", ...skipped] : []),
    ...(plan.beyond?.length ? [`Over the limit of ${plan.maxTickets}, not run either: ${someNumbers(plan.beyond)}`] : []),
    ...(plan.replaces ? [`Pass ${plan.replaces.id} merged no ticket: it is discarded first (its branch ${plan.replaces.branch} is deleted).`] : []),
    `Each run that resolves its ticket is merged into a new branch auto/${plan.feature}-<date> made from ${plan.from}; ${plan.from} and the checkout stay as they are.`,
    `It retries a run that fails on a model error (5, 15, 30 and then every 60 minutes, until its deadline), halts at another failure and ends after ${plan.maxTickets} ticket(s) or ${plan.hours} h. Afterwards the branch is merged into ${plan.from} or dropped, on your word.`,
  ];
}

/**
 * Why a ticket cannot be chosen for a pass: done, not ready-for-agent, or not committed (a pass
 * could never run it). Blocked ones can be chosen: their blockers may be chosen too.
 */
export function choiceBlocker(t: Ticket): string | undefined {
  if (isDone(t)) return `Ticket ${t.number} (${t.title}) is ${t.status} already`;
  if (t.status !== "ready-for-agent") return `Ticket ${t.number} (${t.title}) is ${t.status || "without a Status"}, not ready-for-agent: a pass would not run it`;
  if (t.uncommitted) return `Ticket ${t.number} (${t.title}) is not committed: runs see only committed files`;
  return undefined;
}

/**
 * The chosen tickets of a pass as ids, in number order: each one a ticket of the feature (by id,
 * or by number, also without its leading zeros) that can be chosen (see choiceBlocker); throws
 * for one that is not.
 */
export function chosenTickets(all: readonly Ticket[], feature: string, chosen: readonly string[]): string[] {
  if (chosen.length === 0) throw new Error("No tickets chosen: leave tickets out to run the feature's ready tickets");
  const ids = new Set<string>();
  for (const raw of chosen) {
    const name = raw.trim();
    const ticket = all.find(
      (t) => t.feature === feature && (t.id === name || t.number === name || (/^\d+$/.test(name) && Number(t.number) === Number(name))),
    );
    if (!ticket) throw new Error(`No ticket ${name} in ${feature}`);
    const why = choiceBlocker(ticket);
    if (why) throw new Error(why);
    ids.add(ticket.id);
  }
  return all.filter((t) => ids.has(t.id)).sort((a, b) => Number(a.number) - Number(b.number) || a.number.localeCompare(b.number)).map((t) => t.id);
}

/**
 * Tickets that are done somewhere other than the base branch, so nothing should build them again:
 * those merged in a pass not taken over yet (open), and those in the request of a delivered pass
 * while `requestOpen` says it is. Ticket id → why. In the base branch they are still open until
 * the pass is merged (or its request is merged and pulled).
 */
export function heldTickets(passes: Iterable<AutoPass>, requestOpen: (p: AutoPass) => boolean = () => false): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of passes) {
    const reason = !p.closed
      ? `merged in autopilot pass ${p.id} on ${p.branch}, not taken over yet`
      : p.closed === "delivered" && requestOpen(p)
        ? `in the request of pass ${p.id} (${p.prUrl}), not merged into ${p.from} yet`
        : undefined;
    if (!reason) continue;
    for (const t of p.tickets) if (t.result === "merged") out.set(t.id, reason);
  }
  return out;
}

/** The body of a pass's pull/merge request: what it is, its tickets, and those it did not run */
export function passBody(p: AutoPass): string {
  const merged = p.tickets.filter((t) => t.result === "merged");
  const other = p.tickets.filter((t) => t.result !== "merged");
  return [
    `Autopilot pass ${p.id} over ${p.feature}, by agent-fab: ${merged.length} ticket(s), each implemented, checked and reviewed in a run of its own and merged into ${p.branch} one after another.`,
    "",
    ...merged.map((t) => `- ${t.number} ${t.title} (\`${t.path}\`)`),
    ...(other.length ? ["", "Not in it:", ...other.map((t) => `- ${t.number} ${t.title}: ${t.reason ? `${t.result}, ${t.reason}` : t.result}`)] : []),
    ...(p.reason ? ["", `The pass ended: ${p.reason}`] : []),
    "",
  ].join("\n");
}

/** A branch name part from a feature folder name */
const refPart = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").replace(/\.\.+/g, ".") || "feature";

const today = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface AutoPilotOptions {
  /** Clock (tests) */
  now?: () => number;
  /** Read the backlog (tests); default loadTickets of the repo */
  tickets?: () => Promise<Ticket[]>;
  log?: (message: string) => void;
}

/** The passes of a repo, driven by the runs' state changes in its RunManager */
export class AutoPilot {
  private readonly passes = new Map<string, AutoPass>();
  private stepping = false;
  private again = false;
  private closed = false;
  private readonly listeners = new Set<() => void>();
  /** Passes whose delivery is under way: a second one would push and open twice */
  private readonly delivering = new Set<string>();
  /** Timers that wake a waiting pass for its next try */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly now: () => number;
  private readonly manager: RunManager;
  private readonly options: AutoPilotOptions;

  constructor(manager: RunManager, options: AutoPilotOptions = {}) {
    this.manager = manager;
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  private get dir(): string {
    return join(this.manager.repo, BOARD_DIR, AUTO_DIR);
  }

  /** Read the saved passes; one that was running when the daemon stopped is now interrupted */
  load(): void {
    if (!existsSync(this.dir)) return;
    for (const file of readdirSync(this.dir).filter((f) => f.endsWith(".json"))) {
      try {
        const pass = JSON.parse(readFileSync(join(this.dir, file), "utf8")) as AutoPass;
        if (!pass.id || !Array.isArray(pass.tickets)) continue;
        if (pass.status === "running") {
          pass.status = "interrupted";
          pass.reason = "the daemon stopped while the pass ran";
          pass.endedAt = this.now();
          delete pass.retry;
          this.save(pass);
        }
        this.addStats(pass);
        this.passes.set(pass.id, pass);
      } catch {
        // a broken file is left alone
      }
    }
  }

  /** A pass from before its tickets kept what their runs used: take it from the saved runs */
  private addStats(pass: AutoPass): void {
    let added = false;
    for (const t of pass.tickets) {
      if ((t.stats && t.workedMs !== undefined) || !t.run || (t.result !== "merged" && t.result !== "failed")) continue;
      const run = readSavedRun(this.manager.repo, t.run);
      if (!run?.stats) continue;
      Object.assign(t, usageOf(run));
      added = true;
    }
    if (added) this.save(pass);
  }

  /** All passes, newest first */
  list(): AutoPass[] {
    return [...this.passes.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): AutoPass | undefined {
    return this.passes.get(id);
  }

  /** The running pass, if any */
  get active(): AutoPass | undefined {
    return this.list().find((p) => p.status === "running");
  }

  /** Did this pass merge a run from a sandbox? */
  private passHasSandboxedRuns(pass: AutoPass): boolean {
    return pass.tickets.some((t) => {
      if (t.result !== "merged" || !t.run) return false;
      const run = readSavedRun(this.manager.repo, t.run);
      return run !== undefined && sandboxOf(run) !== "none";
    });
  }

  /** Filters must be checked for a sandboxed pass (or when this board runs sandboxed tickets) */
  private needsFilterCheck(sandboxed: boolean): boolean {
    return sandboxed || this.manager.sandbox !== "none";
  }

  /** Called on every change of a pass */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Start a pass over a feature's tickets: create the collection branch from the checked-out
   * branch and start the first ready ticket.
   */
  async start(feature: string, options: AutoStartOptions = {}): Promise<AutoPass> {
    if (this.closed) throw new Error("The board is stopping");
    const { maxTickets, hours, from, replaces, only } = await this.check(feature, options);
    if (replaces) await this.discard(replaces.id);

    const start = this.now();
    const stem = `auto/${refPart(feature)}-${today(start)}`;
    let branch = stem;
    for (let n = 2; await gitOps.branchExists(this.manager.repo, branch); n++) branch = `${stem}-${n}`;
    await gitOps.git(this.manager.repo, ["branch", "--no-track", branch, from]);

    const pass: AutoPass = {
      id: randomBytes(3).toString("hex"),
      feature,
      branch,
      from,
      maxTickets,
      deadline: start + hours * 3_600_000,
      startedAt: start,
      status: "running",
      tickets: [],
      ...(only ? { only } : {}),
    };
    this.passes.set(pass.id, pass);
    this.changed(pass);
    const chosen = only ? `, only ${only.join(", ")}` : "";
    this.log(`pass ${pass.id}: ${feature} on ${branch} (from ${from}), at most ${maxTickets} ticket(s), ${hours} h${chosen}`);
    await this.step();
    return pass;
  }

  /** What a pass over the feature would do now, without starting it */
  async preview(feature: string, options: AutoStartOptions = {}): Promise<AutoPreview> {
    const { maxTickets, hours, from, tickets, replaces, only } = await this.check(feature, options);
    // planned without the limit, so that the plan also tells which ready tickets it leaves out
    const { order, skipped } = planPass(tickets, feature, this.manager.list(), Number.POSITIVE_INFINITY, await this.notRunnable(tickets), [], only ? new Set(only) : undefined);
    const brief = (t: Ticket) => ({ id: t.id, number: t.number, title: t.title });
    return {
      feature,
      from,
      maxTickets,
      hours,
      order: order.slice(0, maxTickets).map((t) => ({ ...brief(t), ...(t.workflow ? { workflow: t.workflow } : {}) })),
      skipped: skipped.map((s) => ({ ...brief(s.ticket), reason: s.reason, kind: s.kind })),
      beyond: order.slice(maxTickets).map((t) => t.number),
      ...(replaces ? { replaces: { id: replaces.id, branch: replaces.branch } } : {}),
      ...(only ? { only } : {}),
    };
  }

  /**
   * The limits and the branch a pass over the feature starts from, and the empty
   * pass it discards first (see emptyPass); throws what stands in the way
   */
  private async check(
    feature: string,
    options: AutoStartOptions,
  ): Promise<{ maxTickets: number; hours: number; from: string; tickets: Ticket[]; replaces?: AutoPass; only?: string[] }> {
    if (!this.manager.usesGit) throw new Error("The autopilot needs a git repo");
    // a pass starts no run when the chosen sandbox provider is not available
    const sandbox = await this.manager.sandboxBlocker();
    if (sandbox) throw new Error(sandbox);
    const active = this.active;
    if (active) throw new Error(`Pass ${active.id} (${active.feature}) is running; stop it first`);
    // one open pass at a time: a second collection branch made from the same base would conflict
    // with the first one where both change the same files, found only when the second is taken over.
    // One that merged nothing holds nothing to conflict with: the new pass discards it, but not while
    // its run is still on the board, as that run may hold work the person wants to keep
    const open = this.list().find((p) => !p.closed);
    const run = open?.current ? this.manager.get(open.current)?.state : undefined;
    if (open && emptyPass(open) && run) {
      throw new Error(
        `Pass ${open.id} (${open.feature}) merged no ticket, but its run ${run.id} (${run.title}) is still on the board (${run.status}): resume the pass (r, board_auto_resume) or discard the run (d on its line, board_discard) first; a new pass then discards the empty one`,
      );
    }
    if (open && !emptyPass(open)) {
      const resume = open.status === "finished" ? "" : ", resume it (r, board_auto_resume)";
      throw new Error(
        `Pass ${open.id} (${open.feature}) is ${open.status}, not taken over yet: take it over (m or p in the autopilot overview, board_auto_merge or board_auto_deliver)${resume} or discard it (d, board_auto_discard) first`,
      );
    }
    const hours = options.hours ?? DEFAULT_HOURS;
    if (!Number.isFinite(hours) || hours <= 0) throw new Error("hours must be more than 0");
    const tickets = await this.tickets();
    const features = [...new Set(tickets.map((t) => t.feature))];
    if (!features.includes(feature)) {
      throw new Error(`No feature "${feature}" in the backlog${features.length ? ` (features: ${features.join(", ")})` : ""}`);
    }
    const only = options.tickets ? chosenTickets(tickets, feature, options.tickets) : undefined;
    const maxTickets = options.maxTickets ?? only?.length ?? DEFAULT_MAX_TICKETS;
    if (!Number.isInteger(maxTickets) || maxTickets < 1) throw new Error("maxTickets must be a whole number of at least 1");
    const from = await gitOps.currentBranch(this.manager.repo);
    return { maxTickets, hours, from, tickets, ...(open ? { replaces: open } : {}), ...(only ? { only } : {}) };
  }

  /**
   * Take a pass's work over: merge its collection branch into the branch it was made from
   * (--no-ff, in the checkout if that branch is checked out there), then delete it.
   */
  async merge(id: string): Promise<AutoPass> {
    const pass = await this.closable(id);
    const merged = pass.tickets.filter((t) => t.result === "merged").length;
    if (merged === 0) throw new Error(`Pass ${id} merged no ticket into ${pass.branch}: nothing to take over; discard it instead`);
    const message = `agent-fab: autopilot ${pass.feature} (${merged} ticket(s), pass ${pass.id})`;
    const sandboxed = this.passHasSandboxedRuns(pass);
    if (this.needsFilterCheck(sandboxed)) {
      const why = await this.manager.filterBlocker();
      if (why) throw new Error(why);
    }
    const safety = { noHooks: sandboxed, sandboxed };
    const head = await gitOps.currentBranch(this.manager.repo).catch(() => undefined);
    if (head === pass.from) await gitOps.mergeRun(this.manager.repo, pass.branch, pass.from, message, safety);
    else await gitOps.mergeIntoBranch(this.manager.repo, pass.branch, pass.from, message, safety);
    await gitOps.deleteBranch(this.manager.repo, pass.branch, safety);
    pass.closed = "merged";
    this.changed(pass);
    this.log(`pass ${pass.id}: merged ${pass.branch} into ${pass.from}${sandboxed ? " (hooks of the repo were left out: the pass had sandboxed runs)" : ""}`);
    // the base of the other finished runs moved
    void this.manager.refreshBaseStatus();
    return pass;
  }

  /**
   * Deliver a pass as a pull/merge request: push the collection branch and open a request
   * against `from`, with its tickets as the body (the delivery's pr-create.sh, run in a short-lived
   * worktree of the branch). The local branch is deleted then; the request is merged on the forge.
   */
  async deliver(id: string): Promise<AutoPass> {
    this.notDelivering(id);
    this.delivering.add(id);
    try {
      return await this.deliverPass(id);
    } finally {
      this.delivering.delete(id);
    }
  }

  private async deliverPass(id: string): Promise<AutoPass> {
    const pass = await this.closable(id, true, true);
    const merged = pass.tickets.filter((t) => t.result === "merged");
    if (merged.length === 0) throw new Error(`Pass ${id} merged no ticket into ${pass.branch}: nothing to deliver; discard it instead`);
    const sandboxed = this.passHasSandboxedRuns(pass);
    if (this.needsFilterCheck(sandboxed)) {
      const why = await this.manager.filterBlocker();
      if (why) throw new Error(why);
    }
    const repo = this.manager.repo;
    const dir = mkdtempSync(join(tmpdir(), "agent-fab-deliver-"));
    const worktree = join(dir, "worktree");
    const body = join(dir, "body.md");
    writeFileSync(body, passBody(pass));
    try {
      await gitOps.addDetachedWorktree(repo, worktree, pass.branch, sandboxed ? { noHooks: true } : {});
      const result = await runShell({
        cwd: worktree,
        script: readFileSync(this.prCreateScript(), "utf8"),
        language: "shell",
        timeoutMs: 5 * 60_000,
        env: {
          AGENT_FAB_BRANCH: pass.branch,
          AGENT_FAB_BASE_BRANCH: pass.from,
          AGENT_FAB_TITLE: `Autopilot: ${pass.feature} (${merged.length} ticket(s))`,
          AGENT_FAB_RUN_ID: pass.id,
          AGENT_FAB_PR_BODY: body,
          ...(sandboxed ? gitOps.noHooksEnv() : {}),
        },
        signal: new AbortController().signal,
        onOutput: () => {},
      });
      const text = result.output;
      const url = /"pr_url":"([^"]+)"/.exec(text)?.[1];
      if (result.exitCode !== 0 || !url) {
        const fail = text.split("\n").find((l) => l.startsWith("FAIL: "))?.slice(6);
        throw new Error(`Could not deliver pass ${id}: ${fail ?? (result.timedOut ? "timed out" : text.trim().split("\n").slice(-3).join(" ") || `exit ${result.exitCode}`)}`);
      }
      // the request is open: record that first, a failed clean-up must not hide it
      pass.closed = "delivered";
      pass.prUrl = url;
      this.changed(pass);
      this.log(`pass ${pass.id}: delivered ${pass.branch} as ${url}`);
      const cleanupSafety = sandboxed ? { noHooks: true } : {};
      await gitOps.removeWorktree(repo, worktree, pass.branch, false, cleanupSafety).catch(() => undefined);
      await gitOps.deleteBranch(repo, pass.branch, cleanupSafety).catch((err: Error) => this.log(`pass ${pass.id}: could not delete ${pass.branch}: ${err.message}`));
      return pass;
    } finally {
      await gitOps.removeWorktree(repo, worktree, pass.branch, false, sandboxed ? { noHooks: true } : {}).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Tickets a running pass will still take, and why they are not to be started by hand (see plannedTickets) */
  async planned(): Promise<Map<string, string>> {
    if (!this.active) return new Map();
    return plannedTickets(this.list(), await this.tickets(), this.manager.list(), await this.notRunnable(await this.tickets()));
  }

  /**
   * The tickets nothing should build again (see heldTickets): merged in an open pass, or in the
   * request of a delivered pass while origin's branch of it is known here
   * (refs/remotes/origin/<branch>). Once the request is merged its tickets are done in the base
   * branch anyway; once the branch is gone from origin and fetched with --prune, they are free.
   */
  async held(): Promise<Map<string, string>> {
    const open = new Set<string>();
    for (const pass of this.passes.values()) {
      if (pass.closed !== "delivered") continue;
      const known = await gitOps
        .git(this.manager.repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${pass.branch}`])
        .then(() => true, () => false);
      if (known) open.add(pass.id);
    }
    return heldTickets(this.passes.values(), (p) => open.has(p.id));
  }

  /** The tickets a pass passes over, with why: held ones, and those whose Workflow: line names none that can run them */
  private async notRunnable(tickets: readonly Ticket[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const workflows = this.manager.listWorkflows();
    for (const t of tickets) {
      const why = isDone(t) ? undefined : workflowProblem(t, workflows);
      if (why) out.set(t.id, why);
    }
    for (const [id, why] of await this.held()) out.set(id, why);
    return out;
  }

  /** Refuse to touch a pass while its delivery pushes the branch and opens the request */
  private notDelivering(id: string): void {
    if (this.delivering.has(id)) throw new Error(`Pass ${id} is being delivered as a pull/merge request; wait until that is done`);
  }

  /** pr-create.sh next to the repo's own delivery workflow, otherwise the bundled one */
  private prCreateScript(): string {
    const own = join(dirname(this.manager.deliveryPath()), "..", "scripts", "forge", "pr-create.sh");
    return existsSync(own) ? own : join(BUNDLED_WORKFLOWS, "scripts", "forge", "pr-create.sh");
  }

  /** Drop a pass's work: delete its collection branch; nothing is merged */
  async discard(id: string): Promise<AutoPass> {
    const pass = await this.closable(id, false);
    if (await gitOps.branchExists(this.manager.repo, pass.branch)) await gitOps.git(this.manager.repo, ["branch", "-D", pass.branch]);
    pass.closed = "discarded";
    this.changed(pass);
    this.log(`pass ${pass.id}: discarded ${pass.branch}`);
    return pass;
  }

  /** A pass whose branch can be taken over or dropped: not running, not closed, its run off the board */
  private async closable(id: string, needBranch = true, delivering = false): Promise<AutoPass> {
    const pass = this.require(id);
    if (!delivering) this.notDelivering(id);
    if (pass.closed) throw new Error(`Pass ${id} was ${pass.closed} already`);
    if (pass.status === "running") throw new Error(`Pass ${id} is running: stop it first`);
    const run = pass.current ? this.manager.get(pass.current)?.state : undefined;
    if (run) throw new Error(`Run ${run.id} (${run.title}) of pass ${id} is still on the board (${run.status}): discard the run first (d on its line, or board_discard)`);
    if (needBranch && !(await gitOps.branchExists(this.manager.repo, pass.branch))) throw new Error(`The branch ${pass.branch} no longer exists`);
    // git cannot delete a branch a worktree has checked out: refuse before merging anything
    const where = (await gitOps.checkedOutBranches(this.manager.repo)).get(pass.branch);
    if (where) throw new Error(`${pass.branch} is checked out in ${where}: check out another branch there first; nothing was changed`);
    return pass;
  }

  /** Stop a running pass; its active run is cancelled and stays on the board */
  async stop(id: string): Promise<AutoPass> {
    const pass = this.require(id);
    if (pass.status !== "running") throw new Error(`Pass ${id} is ${pass.status}, not running`);
    this.end(pass, "stopped", "stopped by you");
    const run = pass.current ? this.manager.get(pass.current)?.state : undefined;
    if (run && (run.status === "running" || run.status === "waiting" || this.manager.recovering(run.id))) await this.manager.cancel(run.id);
    return pass;
  }

  /**
   * Continue a pass that halted, stopped or was interrupted: its run continues if it was
   * interrupted or cancelled, or failed on a model error; a failed run for another reason is
   * retried only after it was discarded.
   */
  async resume(id: string): Promise<AutoPass> {
    if (this.closed) throw new Error("The board is stopping");
    const pass = this.require(id);
    if (pass.status === "running") throw new Error(`Pass ${id} is running already`);
    if (pass.closed) throw new Error(`Pass ${id} was ${pass.closed}: start a new one`);
    this.notDelivering(id);
    if (pass.status === "finished") throw new Error(`Pass ${id} is finished: start a new one`);
    const active = this.active;
    if (active) throw new Error(`Pass ${active.id} (${active.feature}) is running; stop it first`);
    if (!(await gitOps.branchExists(this.manager.repo, pass.branch))) throw new Error(`The branch ${pass.branch} no longer exists`);
    const run = pass.current ? this.manager.get(pass.current)?.state : undefined;
    this.clearRetry(pass);
    if (run && resumableStatus(run)) {
      await this.manager.resume(run.id);
      const entry = pass.tickets.find((t) => t.run === run.id);
      if (entry) this.update(pass, entry, { result: "running" });
    }
    pass.status = "running";
    delete pass.reason;
    delete pass.endedAt;
    this.changed(pass);
    this.log(`pass ${pass.id}: resumed`);
    await this.step();
    return pass;
  }

  /** Something changed on the board: let the running pass take its next step */
  poke(): void {
    if (this.active) void this.step();
  }

  /** The daemon stops: a running pass is interrupted, and nothing starts any more */
  shutdown(): void {
    this.closed = true;
    for (const pass of this.passes.values()) if (pass.status === "running") this.end(pass, "interrupted", "the daemon stopped while the pass ran");
  }

  // ---------------------------------------------------------------- one step

  /** Act on the running pass's state: wait, merge, halt, finish or start the next ticket */
  private async step(): Promise<void> {
    if (this.stepping) {
      this.again = true;
      return;
    }
    this.stepping = true;
    try {
      do {
        this.again = false;
        const pass = this.active;
        if (pass && !this.closed) await this.advance(pass);
      } while (this.again);
    } finally {
      this.stepping = false;
    }
  }

  private async advance(pass: AutoPass): Promise<void> {
    if (pass.current) {
      const done = await this.settle(pass, pass.current);
      if (!done) return;
    }
    if (pass.status !== "running") return;
    const merged = pass.tickets.filter((t) => t.result === "merged");
    if (merged.length >= pass.maxTickets) {
      const all = pass.only?.every((id) => merged.some((t) => t.id === id));
      return this.end(pass, "finished", all ? `all ${pass.only!.length} chosen ticket(s) merged` : `${pass.maxTickets} ticket(s) merged, the limit`);
    }
    if (this.now() >= pass.deadline) return this.end(pass, "finished", "its time is up");

    let tickets: Ticket[];
    let held: Map<string, string>;
    try {
      tickets = await this.tickets();
      held = await this.notRunnable(tickets);
    } catch (err) {
      if (this.stillRunning(pass)) this.end(pass, "halted", `Could not read the backlog: ${(err as Error).message}`);
      return;
    }
    // stopped (or the daemon stopping) while the backlog was read: start nothing
    if (!this.stillRunning(pass)) return;
    const only = pass.only ? new Set(pass.only) : undefined;
    const { next, skipped } = chooseNextTicket(tickets, pass.feature, new Set(merged.map((t) => t.id)), this.manager.list(), held, only);
    for (const { ticket, reason } of skipped) this.record(pass, ticket, { result: "skipped", reason });
    if (!next) {
      const all = only && [...only].every((id) => merged.some((t) => t.id === id));
      return this.end(pass, "finished", all ? `all ${only.size} chosen ticket(s) merged` : only ? "no chosen ticket left that can run" : "no ready ticket left");
    }

    const title = `${next.number}: ${next.title}`;
    this.clearRetry(pass);
    const sandboxedBase = this.passHasSandboxedRuns(pass);
    try {
      if (this.needsFilterCheck(sandboxedBase)) {
        const why = await this.manager.filterBlocker();
        if (why) throw new Error(why);
      }
      const baseOptions = { base: pass.branch, ...(sandboxedBase ? { baseNoHooks: true } : {}) };
      const run = await this.manager.createRun(workflowOf(next, this.manager.listWorkflows()).path, title, { task: title, ticket: next.path }, baseOptions);
      pass.current = run.id;
      this.record(pass, next, { result: "running", run: run.id, startedAt: run.createdAt });
      this.log(`pass ${pass.id}: ticket ${next.id} runs as ${run.id}`);
      // stopped while the run was being created: it is cancelled like a run stop finds active
      if (!this.stillRunning(pass)) await this.manager.cancel(run.id).catch(() => {});
    } catch (err) {
      if (!this.stillRunning(pass)) return;
      this.record(pass, next, { result: "failed", reason: `could not start: ${(err as Error).message}` });
      this.end(pass, "halted", `Ticket ${next.number} could not start: ${(err as Error).message}`);
    }
  }

  /** The current run: wait while it is active, merge it when it succeeded, halt otherwise. True: go on */
  private async settle(pass: AutoPass, runId: string): Promise<boolean> {
    const entry = pass.tickets.find((t) => t.run === runId);
    const run = this.manager.get(runId)?.state;
    if (!run) {
      // discarded or merged by hand, from the board or a tool
      this.clearRetry(pass);
      const saved = readSavedRun(this.manager.repo, runId);
      const closed = closedAs(saved);
      if (entry) {
        const ended = { endedAt: entry.endedAt ?? this.now(), ...(saved?.stats ? usageOf(saved) : {}) };
        if (closed === "merged") this.update(pass, entry, { result: "merged", reason: "merged by hand", ...ended });
        else this.update(pass, entry, { result: "failed", reason: `run ${runId} was ${closed ?? "removed"}`, ...ended });
      }
      delete pass.current;
      this.changed(pass);
      return true;
    }
    if (run.status === "running" || run.status === "waiting") {
      // resumed by hand while the pass waited: go on with the run, do not resume it again
      if (this.clearRetry(pass)) this.changed(pass);
      if (entry) this.update(pass, entry, { result: "running" });
      return false;
    }
    // it is about to go on by itself; the board says when that is decided
    if (this.manager.recovering(runId)) return false;
    // a wait belongs to the stopped run it was set for; a resume by hand or another end drops it
    if (pass.retry && (!mayPass(run) || (run.resumes ?? 0) !== pass.retry.resumes)) {
      this.clearRetry(pass);
      this.changed(pass);
    }
    if (mayPass(run)) return await this.settlePassing(pass, entry, run);
    if (run.status !== "succeeded") {
      this.clearRetry(pass);
      if (entry) this.update(pass, entry, { result: "failed", reason: `run ${runId} ${run.status}`, endedAt: run.finishedAt ?? this.now(), ...usageOf(run) });
      // a failed run for another reason cannot be resumed: discarding it lets the pass run the ticket afresh;
      // an interrupted or cancelled one continues when the pass is resumed
      const next = run.status === "failed" ? "discard the run (d on its line, or board_discard), then resume the pass to run the ticket again" : "resume the pass to continue it";
      this.end(pass, "halted", `Run ${runId} (${run.title}) ${run.status}: ${next}`);
      return false;
    }
    this.clearRetry(pass);
    // also a run that succeeded while the pass was halted is running until it is merged
    if (entry) this.update(pass, entry, { result: "running" });
    const blocker = this.manager.mergeBlocker(runId);
    if (blocker) {
      this.end(pass, "halted", `Run ${runId} (${run.title}) cannot be merged: ${blocker}`);
      return false;
    }
    // a run may succeed without finishing its ticket, e.g. versions-ticket when its time is up
    let unresolved: string | undefined;
    try {
      unresolved = await this.unresolved(run);
    } catch (err) {
      if (!this.stillRunning(pass)) return false;
      this.end(pass, "halted", `Checking run ${runId} (${run.title}) before merging into ${pass.branch} failed: ${(err as Error).message}`);
      return false;
    }
    if (!this.stillRunning(pass)) return false;
    if (unresolved) {
      if (entry) this.update(pass, entry, { result: "failed", reason: unresolved, endedAt: run.finishedAt ?? this.now(), ...usageOf(run) });
      this.end(
        pass,
        "halted",
        `Run ${runId} (${run.title}) ended, but ${unresolved}: merge it by hand to keep what it has (m on its line, or board_merge) or discard it (d, board_discard), then resume the pass`,
      );
      return false;
    }
    try {
      await this.manager.merge(runId);
    } catch (err) {
      this.end(pass, "halted", `Merging run ${runId} (${run.title}) into ${pass.branch} failed: ${(err as Error).message}`);
      return false;
    }
    const commit = (await gitOps.git(this.manager.repo, ["rev-parse", `refs/heads/${pass.branch}`]).catch(() => "")).trim();
    if (entry) this.update(pass, entry, { result: "merged", ...(commit ? { commit } : {}), endedAt: run.finishedAt ?? this.now(), ...usageOf(run) });
    delete pass.current;
    this.changed(pass);
    this.log(`pass ${pass.id}: merged ${runId} into ${pass.branch}`);
    return true;
  }

  /**
   * A run that failed on a model error or lost its box is retried after 5, 15, 30 and then 60 minutes;
   * a stage that succeeded after a retry starts the series again. No retry starts after the deadline.
   */
  private async settlePassing(pass: AutoPass, entry: AutoTicket | undefined, run: RunState): Promise<boolean> {
    const now = this.now();
    const error = run.error ?? [...run.history].reverse().find((stage) => stage.status === "failed")?.error ?? "model error";
    const waiting = pass.retry;
    if (waiting && waiting.resumes === (run.resumes ?? 0)) {
      if (now < waiting.at) {
        // the timer may have woken early or been cleared: keep the wait armed
        if (!this.retryTimers.has(pass.id)) this.armRetryTimer(pass, waiting.at);
        return false;
      }
      if (now >= pass.deadline) return this.haltAtDeadline(pass, entry, run, waiting.error);
      if (!this.stillRunning(pass)) return false;
      this.clearRetry(pass);
      this.changed(pass);
      this.log(`pass ${pass.id}: retrying run ${run.id}, which ${stoppedBy(run)}`);
      try {
        await this.manager.resume(run.id);
        if (!this.stillRunning(pass)) {
          // stopped while the run's box was being started
          await this.manager.cancel(run.id);
          return false;
        }
        if (entry) this.update(pass, entry, { result: "running" });
      } catch (err) {
        if (!this.stillRunning(pass)) return false;
        // what its box needs could not be started, or somebody else is at it: that may pass as well
        const mayStart = this.manager.busyBlocker(run.id) !== undefined || this.manager.resumeBlocker(run.id) === undefined;
        if (run.lost && mayStart) return this.waitForRetry(pass, entry, run, (err as Error).message, waiting.failures + 1);
        this.clearRetry(pass);
        if (entry) this.update(pass, entry, { result: "failed", reason: `could not resume run ${run.id}: ${(err as Error).message}`, endedAt: run.finishedAt ?? this.now(), ...usageOf(run) });
        this.end(pass, "halted", `Run ${run.id} (${run.title}) ${stoppedBy(run)} and could not be resumed: ${(err as Error).message}`);
        return false;
      }
      return false;
    }
    return this.waitForRetry(pass, entry, run, error, modelRetryFailures(run));
  }

  private waitForRetry(pass: AutoPass, entry: AutoTicket | undefined, run: RunState, error: string, failures: number): false {
    const at = this.now() + retryWaitMs(failures);
    if (at >= pass.deadline) return this.haltAtDeadline(pass, entry, run, error);
    this.scheduleRetry(pass, { error, ...(run.lost ? { lost: true } : {}), at, failures, resumes: run.resumes ?? 0 });
    this.log(`pass ${pass.id}: run ${run.id} ${stoppedBy(run)} (${failures} in a row); next try at ${new Date(at).toISOString()}`);
    return false;
  }

  /** The pass cannot retry the run before its deadline: halt with what stopped it */
  private haltAtDeadline(pass: AutoPass, entry: AutoTicket | undefined, run: RunState, error: string): false {
    this.clearRetry(pass);
    if (entry) this.update(pass, entry, { result: "failed", reason: `run ${run.id} ${stoppedBy(run)}`, endedAt: run.finishedAt ?? this.now(), ...usageOf(run) });
    this.end(
      pass,
      "halted",
      `Run ${run.id} (${run.title}) ${stoppedBy(run)} and cannot be retried before the pass's deadline: ${error}; resume the pass (r, board_auto_resume) to continue it`,
    );
    return false;
  }

  private scheduleRetry(pass: AutoPass, retry: AutoRetry): void {
    pass.retry = retry;
    this.armRetryTimer(pass, retry.at);
    this.changed(pass);
  }

  private armRetryTimer(pass: AutoPass, at: number): void {
    this.clearRetryTimer(pass.id);
    const timer = setTimeout(
      () => {
        this.retryTimers.delete(pass.id);
        this.poke();
      },
      Math.max(0, at - this.now()),
    );
    timer.unref?.();
    this.retryTimers.set(pass.id, timer);
  }

  /** Drop the wait of a pass and its timer; true if it was waiting */
  private clearRetry(pass: AutoPass): boolean {
    this.clearRetryTimer(pass.id);
    if (pass.retry === undefined) return false;
    delete pass.retry;
    return true;
  }

  private clearRetryTimer(id: string): void {
    const timer = this.retryTimers.get(id);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(id);
  }

  /** Why a finished run did not finish its ticket, judged by the ticket's Status in what would be merged; undefined: it did */
  private async unresolved(run: RunState): Promise<string | undefined> {
    const path = run.inputs.ticket;
    if (!path) return undefined;
    const ref = this.manager.mergeTarget(run.id)?.ref ?? run.branch;
    let text: string | undefined;
    if (run.box) {
      // commit what is open in the box first (when the whole branch is merged), then read the branch
      if (!run.versions?.length) await this.manager.commitPending(run.id, `agent-fab(${run.id}): changes before merge`);
      text = await gitOps.git(this.manager.repo, ["show", `${ref}:${path}`]).catch(() => undefined);
    } else if (!run.versions?.length && this.manager.filesThere(run)) {
      // without versions, the merge takes what is in the worktree, also what was changed there by hand
      const file = join(run.worktree, path);
      text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    } else {
      text = await gitOps.git(this.manager.repo, ["show", `${ref}:${path}`]).catch(() => undefined);
    }
    if (text === undefined) return `its ticket ${path} is gone`;
    const { status } = parseTicket(text, "", "");
    return isDone({ status }) ? undefined : `its ticket is not resolved (${status ? `Status ${status}` : "no Status"})`;
  }

  // ---------------------------------------------------------------- bookkeeping

  private tickets(): Promise<Ticket[]> {
    return this.options.tickets ? this.options.tickets() : loadTickets(this.manager.repo);
  }

  /** Add or update the entry of a ticket */
  private record(pass: AutoPass, ticket: Ticket, change: Partial<AutoTicket>): void {
    const entry = pass.tickets.find((t) => t.id === ticket.id);
    if (entry) return this.update(pass, entry, change);
    pass.tickets.push({ id: ticket.id, number: ticket.number, title: ticket.title, path: ticket.path, result: "running", ...change });
    this.changed(pass);
  }

  private update(pass: AutoPass, entry: AutoTicket, change: Partial<AutoTicket>): void {
    const before = JSON.stringify(entry);
    if (change.result !== "skipped" && change.result !== "failed") delete entry.reason;
    // a ticket that runs again (a new run after a failed one was discarded, or a resumed one) has not ended
    if (change.result === "running") {
      delete entry.endedAt;
      delete entry.stats;
      delete entry.workedMs;
    }
    Object.assign(entry, change);
    // the skipped tickets are recorded again on every step: save only what changed
    if (JSON.stringify(entry) !== before) this.changed(pass);
  }

  /** End a running pass; one that ended meanwhile (stopped while a step awaited) keeps how it ended */
  private end(pass: AutoPass, status: Exclude<AutoStatus, "running">, reason: string): void {
    if (pass.status !== "running") return;
    this.clearRetry(pass);
    pass.status = status;
    pass.reason = reason;
    pass.endedAt = this.now();
    this.changed(pass);
    this.log(`pass ${pass.id}: ${status}, ${reason}`);
  }

  private stillRunning(pass: AutoPass): boolean {
    return pass.status === "running" && !this.closed;
  }

  private require(id: string): AutoPass {
    const pass = this.passes.get(id);
    if (!pass) throw new Error(`No pass ${id}`);
    return pass;
  }

  private changed(pass: AutoPass): void {
    this.save(pass);
    for (const listener of this.listeners) listener();
  }

  private save(pass: AutoPass): void {
    try {
      this.manager.ensureBoardDirs();
      const file = join(this.dir, `${pass.id}.json`);
      writeFileAtomic(file, `${JSON.stringify(pass, null, 2)}\n`);
    } catch (err) {
      this.log(`pass ${pass.id}: could not save: ${(err as Error).message}`);
    }
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}
