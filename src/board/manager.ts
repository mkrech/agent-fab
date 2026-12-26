// RunManager: creates runs (worktree + state), starts the runners, stores the state under
// .board/runs/<id>.json and the log under .board/runs/<id>.log.jsonl, and keeps the live logs for watch.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, appendFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowRunner } from "../engine/runner.ts";
import { DELIVERY_NODE_KEY, SANDBOX_DELIVERY_REFUSED, UPDATE_NODE_KEY, createRunState, deliveryStateBlocker, inDelivery, inUpdate, mergeStateBlocker, prUrlOf, resumableStatus, sandboxOf, sandboxPullRequestRefused } from "../engine/state.ts";
import type { AgentBackend, Executors, LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import * as gitOps from "../exec/git.ts";
import { writeFileAtomic } from "./atomic.ts";
import { appendLogEntry, type Board, trimLog } from "./board.ts";
import { RunLogFile, logFileOf, readLogFile } from "./log-file.ts";
import { type LockInfo, acquireLock } from "./lock.ts";
import { createLocalExecutors, pickBackend } from "../exec/local.ts";
import { createBuiltinBackends } from "../exec/agents.ts";
import { opensLocalBinding } from "../exec/srt.ts";
import {
  ensurePrivateRunDirs,
  missingSandboxEnv,
  noneProvider,
  removePrivateRunDirs,
  sandboxProviders as builtinSandboxProviders,
  sandboxUnavailableMessage,
  type Sandbox,
  type SandboxNetworkRules,
  type SandboxProvider,
  type SandboxRun,
} from "../exec/sandbox.ts";
import { readBoardConfig, resolveSandboxReadPath } from "./config.ts";
import { DELIVERY_UNAVAILABLE, type LoadResult, UPDATE_UNAVAILABLE, deliveryUnavailableReason, isFile, loadRunWorkflow, loadWorkflowFile } from "../workflow/load.ts";
import { hasErrors, validateAgents } from "../workflow/validate.ts";
import { placeholders } from "../workflow/template.ts";
import { type Workflow, agentOf, bool, graphAttrs, isLlmNode, parseDuration, returnTarget, str } from "../workflow/model.ts";
import { type ModelRef, describeModel, modelKey, workflowModels } from "../workflow/models.ts";

export const BOARD_DIR = ".board";
const PERSIST_DELAY = 250;

export interface WorkflowInfo {
  path: string;
  name: string;
  /** Example bundled with agent-fab instead of from the repo */
  bundled: boolean;
  load: LoadResult;
  /** Names of the inputs.X placeholders in the graph */
  inputs: string[];
}

export interface ManagedRun {
  state: RunState;
  runner?: WorkflowRunner;
  /** Resolves when the current runner has fully ended (cancel/shutdown wait for it) */
  finished?: Promise<unknown>;
  log: LogEntry[];
  /** Entries dropped from the front of log (MAX_LOG / MAX_LOG_BYTES), so log[i] is entry logDropped + i */
  logDropped?: number;
}

/** A run file under .board/runs that could not be read when the board loaded the runs */
export interface UnreadableRunFile {
  /** The file name in .board/runs */
  file: string;
  /** Why it could not be read */
  error: string;
}

export interface ManagerOptions {
  repo: string;
  /** Custom executors (demo, tests); otherwise the agent backend + shell + git */
  executors?: (run: RunState) => Executors;
  /** Where save and load problems are reported (the daemon log); default silent */
  log?: (message: string) => void;
  /** Agent backends of the real executors, the first is the default; default: pi, opencode and claude */
  backends?: readonly AgentBackend[];
  /** Default agent among the built-in backends (pi, opencode, claude); default pi */
  defaultAgent?: string;
  /** Without git: no worktree, no merge (demo) */
  noGit?: boolean;
  /** pi command of the built-in pi backend */
  piCommand?: string;
  /**
   * Sandbox provider new runs use; the repo's .board/config.json `sandbox` decides when this is not
   * given (and without the setting, none applies). A running board keeps the provider it started with.
   */
  sandboxProvider?: SandboxProvider;
  /** Providers the board knows, e.g. to find the provider recorded by a resumed run; default the built-in ones plus sandboxProvider */
  sandboxProviders?: readonly SandboxProvider[];
  /** Sandbox provider name for new runs (takes the place of .board/config.json's sandbox) */
  sandbox?: string;
  /**
   * Directory for the worktrees of new runs (absolute, or relative to the repo). Default: next
   * to the repo. Existing runs keep their worktree.
   */
  worktreeDir?: string;
  /**
   * Checks one model before a run starts (throws with the provider's error). Default: the check of
   * the model's agent backend (pi: a tiny prompt), but only with the real executors; custom executors (demo, tests) skip it
   * unless they pass their own check.
   */
  checkModel?: (ref: ModelRef, cwd: string) => Promise<void>;
  /** How long a timed-out agent may take to stop, in ms (for tests); default 30000 */
  abortGraceMs?: number;
  /** Grace period between SIGTERM and SIGKILL for stopped processes, in ms (for tests); default KILL_GRACE_MS (5 s) */
  killGraceMs?: number;
}

/** State of the models the board's workflows use, checked once when the board starts */
export type ModelCheckState =
  | { state: "unchecked" }
  | { state: "checking" }
  | { state: "ok"; models: string[]; at: number }
  | { state: "failed"; failures: { model: string; error: string }[]; at: number };

const HERE = dirname(fileURLToPath(import.meta.url));
// src/board in a checkout, dist/src/board in the built package: the examples are in the package root
export const BUNDLED_WORKFLOWS = [resolve(HERE, "../../examples/workflows"), resolve(HERE, "../../../examples/workflows")]
  .find((dir) => existsSync(dir)) ?? resolve(HERE, "../../examples/workflows");

/** Escape gitignore pattern characters, so a repo name like "app[1]" matches literally */
export function escapeGitignore(name: string): string {
  return name.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`);
}

/** Mark a run as interrupted; a running or waiting stage counts as cancelled */
function markInterrupted(state: RunState): void {
  // End time = last activity; when loading old state not "now", otherwise the duration keeps counting
  const end = state.finishedAt ?? state.updatedAt ?? Date.now();
  // Keep the runtime up to the last activity (crash without a clean end)
  if (state.activeSince !== undefined) {
    state.activeMs = (state.activeMs ?? 0) + Math.max(0, end - state.activeSince);
    delete state.activeSince;
  }
  state.status = "interrupted";
  state.error = "agent-fab was quit while the run was active";
  state.finishedAt = end;
  delete state.pending;
  const last = state.history.at(-1);
  if (last && (last.status === "running" || last.status === "waiting")) {
    last.status = "cancelled";
    last.endedAt ??= end;
  }
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

/** Update sub-workflow of a board dir: its own workflows/lib/update.dot, otherwise the bundled one */
export function updatePathOf(boardDir: string): string {
  const own = join(boardDir, "workflows", "lib", "update.dot");
  return isFile(own) ? own : join(BUNDLED_WORKFLOWS, "lib", "update.dot");
}

/** Delivery sub-workflow of a board dir: its own workflows/lib/deliver-pr.dot, otherwise the bundled one */
export function deliveryPathOf(boardDir: string): string {
  const own = join(boardDir, "workflows", "lib", "deliver-pr.dot");
  return isFile(own) ? own : join(BUNDLED_WORKFLOWS, "lib", "deliver-pr.dot");
}

/** Workflow files ending in .fabro left in .board/workflows/ or its lib/: no longer loaded */
export function legacyWorkflowFiles(boardDir: string): string[] {
  const found: string[] = [];
  for (const dir of [join(boardDir, "workflows"), join(boardDir, "workflows", "lib")]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".fabro")) found.push(join(dir, entry.name));
    }
  }
  return found.sort();
}

/** What m merges: for runs with versions the last published version, otherwise the run branch */
export function mergeTargetOf(s: RunState): { ref: string; label: string } {
  const last = s.versions?.at(-1);
  return last ? { ref: last.tag, label: `v${last.n} (${last.tag})` } : { ref: s.branch, label: s.branch };
}

/**
 * The new time budget for a change: absolute ("30m") or relative ("+15m", "-5m"), at least one
 * minute. Throws for a spec that is not a duration.
 */
export function nextBudget(currentMs: number | undefined, spec: string): number {
  const m = /^\s*([+-]?)\s*(.+)$/.exec(spec);
  const amount = m ? parseDuration(m[2]) : undefined;
  if (amount === undefined) throw new Error(`"${spec}" is not a duration (e.g. 30m, +15m, 1h)`);
  const sign = m![1];
  const current = currentMs ?? 0;
  return Math.max(60_000, sign === "+" ? current + amount : sign === "-" ? current - amount : amount);
}

/**
 * The workflows of a board dir (its workflows/, then the bundled ones whose name the repo does
 * not use), each loaded, with the inputs.X its graph asks for.
 */
export function listWorkflowsOf(boardDir: string): WorkflowInfo[] {
  const result: WorkflowInfo[] = [];
  // File names without extension from the repo; examples with the same name are hidden
  const repoNames = new Set<string>();
  const stem = (file: string) => file.replace(/\.dot$/, "");
  const scan = (dir: string, bundled: boolean) => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".dot")) continue;
      if (bundled && repoNames.has(stem(file))) continue;
      if (!bundled) repoNames.add(stem(file));
      const path = join(dir, file);
      const load = loadWorkflowFile(path);
      const inputs = new Set<string>();
      if (load.workflow) {
        const texts = [str(load.workflow.attrs, "goal") ?? "", str(load.workflow.attrs, "model_stylesheet") ?? ""];
        for (const t of texts) for (const p of placeholders(t)) if (p.startsWith("inputs.")) inputs.add(p.slice(7));
        for (const node of load.workflow.nodes.values()) {
          for (const t of [str(node.attrs, "prompt") ?? "", str(node.attrs, "script") ?? ""]) {
            for (const p of placeholders(t)) if (p.startsWith("inputs.")) inputs.add(p.slice(7));
          }
        }
      }
      // the dialog refuses to start a run that promises a PR/MR it cannot open
      if (load.workflow && bool(load.workflow.attrs, "pull_request") && !hasErrors(load.diagnostics)) {
        const why = deliveryUnavailableReason(loadRunWorkflow(path, deliveryPathOf(boardDir), updatePathOf(boardDir)));
        if (why) load.diagnostics.push({ level: "error", message: `pull_request=true, but the delivery as PR/MR is unavailable: ${why}` });
      }
      result.push({ path, name: load.workflow?.name ?? file, bundled, load, inputs: [...inputs] });
    }
  };
  scan(join(boardDir, "workflows"), false);
  scan(BUNDLED_WORKFLOWS, true);
  return result;
}

export class RunManager implements Board {
  readonly repo: string;
  readonly repoName: string;
  private readonly options: ManagerOptions;
  private readonly runs = new Map<string, ManagedRun>();
  /** Result of the model check (checkAllModels); runs are refused only while it says failed */
  private modelState: ModelCheckState = { state: "unchecked" };
  private modelCheck: Promise<ModelCheckState> | undefined;
  /** Tickets whose run is being created right now (createRun awaits the model check) */
  private readonly startingTickets = new Set<string>();
  /** Runs with an async action in progress (return, update, merge, discard) */
  private readonly busy = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  /** Runs whose last save failed: their error is logged once until a save succeeds again */
  private readonly saveFailed = new Set<string>();
  /** The log files of the runs on the board; a merged or delivered run keeps its file without a writer */
  private readonly logFiles = new Map<string, RunLogFile>();
  /** Run files that could not be read when loadPersisted ran */
  private readonly unreadable: UnreadableRunFile[] = [];
  private log: (message: string) => void;
  private notifyScheduled = false;
  private shuttingDown = false;
  private releaseLock: (() => void) | undefined;
  private agentBackends: readonly AgentBackend[] | undefined;
  /** Every sandbox provider this board can resolve by name (built-ins, configured and injected ones) */
  private readonly providersById: Map<string, SandboxProvider>;
  private readonly providerIds: string[];
  /** The provider name new runs use, read from the main checkout's config when the board starts */
  private readonly newRunSandbox: string;
  /** Names of host variables from .board/config.json sandboxEnv */
  private readonly sandboxEnvNames: readonly string[];
  /** Host paths from .board/config.json sandboxRead */
  private readonly sandboxReadPaths: readonly string[];
  /** Driver names from .board/config.json sandboxFilters allowed to run on the host for sandboxed runs */
  private readonly sandboxFilters: readonly string[];
  /** Hosts from .board/config.json sandboxHosts every process of a run may reach */
  private readonly sandboxHostNames: readonly string[];
  /** The sandbox the current runner and host-side git share; replaced when a run restarts */
  private readonly activeSandboxes = new Map<string, Promise<Sandbox>>();
  /** Every sandbox opened per run, including ones replaced by a restarted runner, so closing stops them all */
  private readonly sandboxes = new Map<string, Promise<Sandbox>[]>();

  constructor(options: ManagerOptions) {
    this.options = options;
    this.repo = options.repo;
    this.repoName = basename(options.repo);
    this.log = options.log ?? (() => {});
    const byId = new Map<string, SandboxProvider>();
    for (const provider of [
      ...(options.sandboxProvider ? [options.sandboxProvider] : []),
      ...(options.sandboxProviders ?? []),
      ...builtinSandboxProviders,
    ]) {
      if (!byId.has(provider.id)) byId.set(provider.id, provider);
    }
    this.providersById = byId;
    this.providerIds = [...byId.keys()];
    // The main checkout's configuration, read once when the daemon (this board) starts. Never a run's branch.
    const config = readBoardConfig(this.repo, this.providerIds);
    this.sandboxEnvNames = config.sandboxEnv ?? [];
    this.sandboxReadPaths = config.sandboxRead ?? [];
    this.sandboxFilters = config.sandboxFilters ?? [];
    this.sandboxHostNames = config.sandboxHosts ?? [];
    if (options.sandboxProvider) {
      this.newRunSandbox = options.sandboxProvider.id;
    } else if (options.sandbox !== undefined) {
      if (!byId.has(options.sandbox)) {
        throw new Error(`Unknown sandbox "${options.sandbox}" (available: ${this.providerIds.join(", ")})`);
      }
      this.newRunSandbox = options.sandbox;
    } else {
      this.newRunSandbox = config.sandbox ?? "none";
      if (!byId.has(this.newRunSandbox)) {
        throw new Error(`Unknown sandbox "${this.newRunSandbox}" (available: ${this.providerIds.join(", ")})`);
      }
    }
  }

  /** The sandbox provider name new runs use: the setting, or none */
  get sandbox(): string {
    return this.newRunSandbox;
  }

  /** Hosts from .board/config.json sandboxHosts every process of a run may reach */
  get sandboxHosts(): readonly string[] {
    return this.sandboxHostNames;
  }

  /** Where problems saving or loading runs are reported (the daemon log) */
  setLog(log: (message: string) => void): void {
    this.log = log;
  }

  /** Why the run cannot be acted on right now: an async action is running on it */
  private busyBlocker(id: string): string | undefined {
    const what = this.busy.get(id);
    return what ? `The run is busy with ${what}; wait until that is done and try again` : undefined;
  }

  /** Mark a run busy synchronously before its first await and clear it when the action ends */
  private async withBusy<T>(id: string, what: string, fn: () => Promise<T> | T): Promise<T> {
    this.busy.set(id, what);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }

  /** Agent backends of the real executors: options.backends, otherwise pi, opencode and claude; the first is the default */
  get backends(): readonly AgentBackend[] {
    this.agentBackends ??= this.options.backends?.length
      ? this.options.backends
      : createBuiltinBackends({
          sessionDir: join(this.boardDir, "sessions"),
          ...(this.options.piCommand ? { piCommand: this.options.piCommand } : {}),
          ...(this.options.defaultAgent ? { defaultAgent: this.options.defaultAgent } : {}),
        });
    return this.agentBackends;
  }

  /** Agent of nodes without an agent attribute */
  get defaultAgent(): string | undefined {
    return this.backends[0]?.id;
  }

  /** Errors for agents the board does not have; with custom executors (demo, tests) nothing is known */
  private checkAgents(load: LoadResult): LoadResult {
    if (load.workflow && !this.options.executors) load.diagnostics.push(...validateAgents(load.workflow, this.backends));
    return load;
  }

  /** A run's workflow with its attached delivery and update, checked against the board's agents */
  private loadRun(path: string): LoadResult {
    return this.checkAgents(loadRunWorkflow(path, this.deliveryPath(), this.updatePath()));
  }

  /** Absolute directory for new worktrees, undefined = next to the repo */
  get worktreeDir(): string | undefined {
    const dir = this.options.worktreeDir;
    return dir ? resolve(this.repo, dir) : undefined;
  }

  get boardDir(): string {
    return join(this.repo, BOARD_DIR);
  }

  // ---------------------------------------------------------------- Observing

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    setImmediate(() => {
      this.notifyScheduled = false;
      for (const l of this.listeners) l();
    });
  }

  list(): RunState[] {
    return [...this.runs.values()].map((r) => r.state);
  }

  get(id: string): ManagedRun | undefined {
    return this.runs.get(id);
  }

  /** The log of every run is kept here anyway (see appendLog) */
  watch(_id: string): () => void {
    return () => {};
  }

  // ---------------------------------------------------------------- Lock

  /**
   * Acquire the lock for this repo (throws LockError if another instance is running).
   * Returns the orphaned lock that was taken over, if there was one.
   */
  lock(): LockInfo | undefined {
    if (this.releaseLock) return undefined;
    this.ensureExcludes();
    const { release, tookOver } = acquireLock(this.boardDir);
    this.releaseLock = release;
    return tookOver;
  }

  unlock(): void {
    this.releaseLock?.();
    this.releaseLock = undefined;
  }

  // ---------------------------------------------------------------- Loading and saving

  /** Run files that could not be read when loadPersisted ran, with why */
  unreadableRuns(): UnreadableRunFile[] {
    return [...this.unreadable];
  }

  /** Load saved runs; running ones count as interrupted after a restart */
  loadPersisted(): void {
    const dir = join(this.boardDir, "runs");
    if (!existsSync(dir)) return;
    this.unreadable.length = 0;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".json")) continue;
      const path = join(dir, file);
      try {
        const state = JSON.parse(readFileSync(path, "utf8")) as RunState;
        if (!state || typeof state !== "object" || typeof state.id !== "string") throw new Error("not a run state");
        if (state.merged) continue;
        // run files from before sandboxes count as none
        state.sandbox = sandboxOf(state);
        // also repair "interrupted": older state left the last stage on "running"
        if (state.status === "running" || state.status === "waiting" || state.status === "interrupted") markInterrupted(state);
        const managed: ManagedRun = { state, log: [] };
        const logFile = logFileOf(this.boardDir, state.id);
        this.logFiles.set(state.id, new RunLogFile(logFile, state.id, (message) => this.log(message)));
        for (const entry of readLogFile(logFile)) this.addLogEntry(managed, entry);
        this.runs.set(state.id, managed);
      } catch (err) {
        const message = (err as Error).message;
        this.unreadable.push({ file, error: message });
        this.log(`could not read run file ${path}: ${message}`);
      }
    }
    this.notify();
  }

  /** Create .board/runs and .board/sessions, and keep the board's state out of git */
  ensureBoardDirs(): void {
    mkdirSync(join(this.boardDir, "runs"), { recursive: true });
    mkdirSync(join(this.boardDir, "sessions"), { recursive: true });
    this.ensureExcludes();
  }

  /** Never commit state, sessions and lock: exclude locally without changing .gitignore */
  private ensureExcludes(): void {
    if (this.options.noGit) return;
    try {
      const exclude = this.excludeFile();
      if (!exclude) return;
      mkdirSync(dirname(exclude), { recursive: true });
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      const wanted = ["/.board/runs/", "/.board/sessions/", "/.board/sandboxes/", "/.board/auto/", "/.board/lock", "/.board/lock.takeover", "/.board/daemon.log"];
      // a worktree directory inside the repo must not show up as untracked in the main checkout
      const dir = this.worktreeDir;
      if (dir) {
        const inside = relative(this.repo, dir);
        if (inside === "") wanted.push(`/${escapeGitignore(this.repoName)}-run-*/`); // the repo root itself
        else if (!inside.startsWith("..") && !isAbsolute(inside)) wanted.push(`/${inside.split(sep).map(escapeGitignore).join("/")}/`);
      }
      const missing = wanted.filter((l) => !current.split("\n").includes(l));
      if (missing.length > 0) appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
    } catch {
      // not critical
    }
  }

  /**
   * The repo's info/exclude. Asked from git instead of assuming <repo>/.git/info/exclude: in a
   * linked worktree or with a separate git dir, .git is a file and the exclude lives elsewhere.
   */
  private excludeFile(): string | undefined {
    try {
      const path = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: this.repo, encoding: "utf8" }).trim();
      return path ? resolve(this.repo, path) : undefined;
    } catch {
      return undefined;
    }
  }

  private schedulePersist(state: RunState): void {
    if (this.shuttingDown || this.persistTimers.has(state.id)) return;
    this.persistTimers.set(
      state.id,
      setTimeout(() => {
        this.persistTimers.delete(state.id);
        this.persistNow(state);
      }, PERSIST_DELAY),
    );
  }

  private persistNow(state: RunState): void {
    const file = join(this.boardDir, "runs", `${state.id}.json`);
    try {
      writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
      this.saveFailed.delete(state.id);
    } catch (err) {
      // saving is best effort; say so once per run until a save succeeds again
      if (!this.saveFailed.has(state.id)) {
        this.saveFailed.add(state.id);
        this.log(`could not save run ${state.id} to ${file}: ${(err as Error).message}`);
      }
    }
  }

  /** Write pending saves immediately (on quit) */
  flush(): void {
    for (const [id, timer] of this.persistTimers) {
      clearTimeout(timer);
      const run = this.runs.get(id);
      if (run) this.persistNow(run.state);
    }
    this.persistTimers.clear();
    for (const logFile of this.logFiles.values()) logFile.flush();
  }

  // ---------------------------------------------------------------- Workflows

  listWorkflows(): WorkflowInfo[] {
    return listWorkflowsOf(this.boardDir).map((info) => ({ ...info, load: this.checkAgents(info.load) }));
  }

  // ---------------------------------------------------------------- Creating and controlling runs

  /**
   * Start a run of the workflow in a new worktree. `base`: the branch it starts from and merges into;
   * by default the branch checked out in the repo.
   */
  async createRun(workflowPath: string, title: string, inputs: Record<string, string>, options: { base?: string; baseNoHooks?: boolean } = {}): Promise<RunState> {
    // one run per ticket: s refuses a second one, and this catches a second start of the same
    // ticket while the first is still being created (model check, worktree)
    const ticket = inputs.ticket;
    if (ticket) {
      const other = this.list().find((r) => !r.merged && r.inputs.ticket === ticket);
      if (other) throw new Error(`Ticket ${ticket} already has run ${other.id} (${other.status}); discard it with d to start again`);
      if (this.startingTickets.has(ticket)) throw new Error(`A run for ticket ${ticket} is already being started`);
      this.startingTickets.add(ticket);
    }
    try {
      return await this.createRunUnchecked(workflowPath, title, inputs, options.base, options.baseNoHooks === true);
    } finally {
      if (ticket) this.startingTickets.delete(ticket);
    }
  }

  private async createRunUnchecked(workflowPath: string, title: string, inputs: Record<string, string>, base: string | undefined, baseNoHooks: boolean): Promise<RunState> {
    const load = this.loadRun(workflowPath);
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    const workflow = load.workflow;
    // pull_request=true promises a PR/MR: do not start a run that would end without one
    if (bool(workflow.attrs, "pull_request") && !workflow.delivery) {
      throw new Error(`pull_request=true, but the delivery as PR/MR is unavailable: ${deliveryUnavailableReason(load)}`);
    }
    // no fallback to none: a run does not start when its chosen sandbox provider is not available
    const sandbox = await this.requireSandbox(this.newRunSandbox);
    // the board may have stopped while the provider was asked: create no worktree and start no runner
    this.assertBoardRunning();
    if (bool(workflow.attrs, "pull_request") && sandbox.id !== "none") {
      throw new Error(sandboxPullRequestRefused(sandbox.id));
    }
    // the models were checked when the board started; only after a failure is a run refused, and
    // the check repeated first, so a renewed login works without restarting the board
    if (this.modelState.state === "failed") {
      const result = await this.checkAllModels();
      if (result.state === "failed") {
        throw new Error(`Model not reachable, run not started. ${result.failures.map((f) => `${f.model}: ${f.error}`).join("; ")} (c checks again)`);
      }
      this.assertBoardRunning();
    }
    this.ensureBoardDirs();

    const id = shortId();
    const branch = `run/${id}`;
    let worktree = this.repo;
    let baseBranch = base ?? "main";
    if (!this.options.noGit) {
      if (!(await gitOps.hasCommits(this.repo))) throw new Error("The repo has no commit yet; please create an initial commit first");
      if (base === undefined) baseBranch = await gitOps.currentBranch(this.repo);
      else if (!(await gitOps.branchExists(this.repo, base))) throw new Error(`The base branch "${base}" does not exist`);
      const dir = this.worktreeDir;
      if (dir) {
        if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`The worktree directory is a file, not a directory: ${dir}`);
        mkdirSync(dir, { recursive: true });
      }
      worktree = gitOps.worktreePathFor(this.repo, id, dir);
      await gitOps.createWorktree(this.repo, worktree, branch, baseBranch, baseNoHooks ? { noHooks: true } : {});
    }

    const state = createRunState({
      id,
      title,
      workflow,
      workflowPath: resolve(workflowPath),
      repo: this.repo,
      repoName: this.repoName,
      worktree,
      branch,
      baseBranch,
      inputs,
      sandbox: sandbox.id,
    });
    const managed: ManagedRun = { state, log: [] };
    this.logFiles.set(id, new RunLogFile(logFileOf(this.boardDir, id), id, (message) => this.log(message)));
    this.runs.set(id, managed);
    this.startRunner(managed, workflow, {}, sandbox);
    return state;
  }

  /** State of the model check, for the board's header */
  get models(): ModelCheckState {
    return this.modelState;
  }

  /**
   * Check every model the board's workflows use (repo and bundled ones), each once and in
   * parallel: a tiny prompt through pi (see checkModel). The board runs it in the background when
   * it starts and again on c; a run start waits for it only after a failure. Concurrent calls
   * share one check. Without a check function (demo, tests with their own executors) all count ok.
   */
  checkAllModels(): Promise<ModelCheckState> {
    if (this.modelCheck) return this.modelCheck;
    const check = this.options.checkModel
      ?? (this.options.executors ? undefined : async (ref: ModelRef, cwd: string) => pickBackend(this.backends, ref.agent).checkModel?.(ref, cwd));
    const run = async (): Promise<ModelCheckState> => {
      const refs = new Map<string, ModelRef>();
      for (const info of this.listWorkflows()) {
        if (!info.load.workflow || hasErrors(info.load.diagnostics)) continue;
        for (const found of workflowModels(info.load.workflow, { inputs: {}, vars: {} })) {
          // agent=pi and no agent are the same backend: check the model once
          const ref = { ...found, ...(this.defaultAgent && !found.agent ? { agent: this.defaultAgent } : {}) };
          refs.set(modelKey(ref), ref);
        }
      }
      const list = [...refs.values()];
      if (!check || list.length === 0) return { state: "ok", models: list.map((ref) => describeModel(ref, this.defaultAgent)), at: Date.now() };
      this.modelState = { state: "checking" };
      this.notify();
      const results = await Promise.allSettled(list.map((ref) => check(ref, this.repo)));
      const failures = results.flatMap((r, i) => (r.status === "rejected" ? [{ model: describeModel(list[i]!, this.defaultAgent), error: (r.reason as Error).message }] : []));
      return failures.length > 0 ? { state: "failed", failures, at: Date.now() } : { state: "ok", models: list.map((ref) => describeModel(ref, this.defaultAgent)), at: Date.now() };
    };
    this.modelCheck = run().then(
      (result) => {
        this.modelState = result;
        this.modelCheck = undefined;
        this.notify();
        return result;
      },
      (err: Error) => {
        this.modelState = { state: "failed", failures: [{ model: "?", error: err.message }], at: Date.now() };
        this.modelCheck = undefined;
        this.notify();
        return this.modelState;
      },
    );
    return this.modelCheck;
  }

  /** Can this run be resumed? Otherwise returns the reason */
  resumeBlocker(id: string): string | undefined {
    const busy = this.busyBlocker(id);
    if (busy) return busy;
    const run = this.runs.get(id);
    if (!run) return "Run not found";
    const s = run.state;
    if (!resumableStatus(s)) {
      if (s.status !== "failed") return "Only interrupted or cancelled runs can be resumed";
      if (s.modelError && inDelivery(s)) return "The run failed in its delivery as PR/MR on a model error; retry it with p";
      if (s.modelError && inUpdate(s)) return `The run failed in its update with ${s.baseBranch} on a model error; retry it with u`;
      const failed = [...s.history].reverse().find((stage) => stage.status === "failed");
      const why = s.error ?? failed?.error ?? failed?.summary ?? "for another reason";
      return `Only interrupted or cancelled runs can be resumed (or runs that failed on a model error): this run failed: ${why}`;
    }
    if (!s.currentNode) return "The run has not reached a node yet";
    if (!this.options.noGit && !existsSync(s.worktree)) return `The worktree ${s.worktree} no longer exists`;
    if (!existsSync(s.workflowPath)) return `The workflow file ${s.workflowPath} no longer exists`;
    // interrupted in the delivery: it needs the delivery file to continue
    if (inDelivery(s)) {
      const load = this.loadRun(s.workflowPath);
      if (load.workflow?.delivery !== s.context[DELIVERY_NODE_KEY]) {
        const why = deliveryUnavailableReason(load) ?? `the delivery node is now ${load.workflow?.delivery}, not ${String(s.context[DELIVERY_NODE_KEY])}`;
        return `The run stopped in its delivery as PR/MR, which cannot continue: ${why}`;
      }
    }
    // interrupted in the update: it needs the update file to continue
    if (inUpdate(s)) {
      const load = this.loadRun(s.workflowPath);
      if (load.workflow?.update !== s.context[UPDATE_NODE_KEY]) {
        return `The run stopped in its update with ${s.baseBranch}, which cannot continue: lib/update.dot is missing or changed; use u to start the update again`;
      }
    }
    const workflow = this.loadRun(s.workflowPath).workflow;
    if (workflow && bool(workflow.attrs, "pull_request") && sandboxOf(s) !== "none") {
      return sandboxPullRequestRefused(sandboxOf(s));
    }
    return undefined;
  }

  /**
   * Resume an interrupted or cancelled run, or one that failed on a model error, at the current
   * node. The workflow is reloaded, so changes to it apply from here on.
   */
  resume(id: string): Promise<void> {
    const blocker = this.resumeBlocker(id);
    if (blocker) throw new Error(blocker);
    const run = this.runs.get(id)!;
    const load = this.loadRun(run.state.workflowPath);
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    const workflow = load.workflow;
    if (bool(workflow.attrs, "pull_request") && sandboxOf(run.state) !== "none") {
      throw new Error(sandboxPullRequestRefused(sandboxOf(run.state)));
    }
    this.ensureBoardDirs();
    const start = () => this.startRunnerChecked(run, workflow);
    // none needs no wait; other providers ask about availability first, and the run stays busy meanwhile
    return this.sandboxProviderOf(sandboxOf(run.state)) === noneProvider ? start() : this.withBusy(id, "a resume", start);
  }

  /**
   * Can this run be returned with notes (key R)? Otherwise returns why and what to do instead.
   * Finished runs (succeeded or failed) that would still be merged locally and still have their
   * worktree and workflow. Active, delivered as PR/MR, or worktree gone cannot be returned.
   */
  returnBlocker(id: string): string | undefined {
    const busy = this.busyBlocker(id);
    if (busy) return busy;
    return this.returnBlockerNow(id);
  }

  private returnBlockerNow(id: string): string | undefined {
    const run = this.runs.get(id);
    if (!run) return "Run not found";
    const s = run.state;
    if (s.status === "running" || s.status === "waiting") {
      return "The run is still active: wait until it finishes, or steer its agent with s (board_steer) to change its course";
    }
    if (s.status !== "succeeded" && s.status !== "failed") {
      const instead = s.status === "interrupted" || s.status === "cancelled" ? "resume it with r instead" : "discard it with d instead";
      return `Only finished runs that succeeded or failed can be returned (this run is ${s.status}: ${instead})`;
    }
    const pr = prUrlOf(s);
    if (pr) return `The run was delivered as a pull/merge request (${pr}); make the changes there, or discard it with d and start again`;
    if (!this.options.noGit && !existsSync(s.worktree)) {
      return `The worktree ${s.worktree} no longer exists; discard the run with d and start the ticket again`;
    }
    if (!this.options.noGit && gitOps.mergeInProgressSync(this.hostGitTargetFor(s))) {
      return `The worktree ${s.worktree} has an unfinished merge of ${s.baseBranch} (a failed update): resolve and commit it there, or abort it with git merge --abort, then return again; or u tries the update again`;
    }
    if (!existsSync(s.workflowPath)) return `The workflow file ${s.workflowPath} no longer exists; discard the run with d and start again`;
    const load = this.loadRun(s.workflowPath);
    if (!load.workflow || hasErrors(load.diagnostics)) {
      return `Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`;
    }
    if (!returnTarget(load.workflow)) {
      const named = str(load.workflow.attrs, "return_to");
      return named ? `return_to "${named}" is not an agent stage of the workflow` : "The workflow has no agent stage to return to; name one with return_to";
    }
    return undefined;
  }

  /**
   * Send a finished run back with what should be better (key R): commit changes made in the
   * worktree by hand first, record the notes as a stage, and go on at return_to or the first agent
   * stage in the same worktree and session. Checks and reviews run again; the run waits for a
   * merge as before.
   */
  async returnRun(id: string, notes: string): Promise<void> {
    const text = typeof notes === "string" ? notes.trim() : "";
    if (!text) throw new Error("Returning a run needs notes: what should be better");
    const blocker = this.returnBlocker(id);
    if (blocker) throw new Error(blocker);
    await this.withBusy(id, "a return", async () => {
      const run = this.runs.get(id);
      if (!run) throw new Error("Run not found");
      // changes the person made in the worktree by hand are committed first and are not lost
      if (!this.options.noGit && existsSync(run.state.worktree)) {
        await gitOps.commitAll(await this.gitTargetFor(run.state), `agent-fab(${id}): changes before return`);
      }
      // recheck after the await: the run or its worktree may have changed meanwhile
      const after = this.returnBlockerNow(id);
      if (after) throw new Error(after);
      const load = this.loadRun(run.state.workflowPath);
      if (!load.workflow) throw new Error("Invalid workflow");
      this.ensureBoardDirs();
      await this.startRunnerChecked(run, load.workflow, { returnNotes: text });
    });
  }

  /** Alias in the vocabulary of the board's other run actions (returnRun). */
  return(id: string, notes: string): Promise<void> {
    return this.returnRun(id, notes);
  }

  /** Update sub-workflow: the repo's .board/workflows/lib/update.dot, otherwise the bundled one */
  updatePath(): string {
    return updatePathOf(this.boardDir);
  }

  /**
   * Can this run be brought up to date with its base (key u)? Otherwise returns the reason.
   * Finished runs that would be merged locally: succeeded, a failed update (tried again), or a
   * failed delivery before a request was opened.
   */
  updateBlocker(id: string): string | undefined {
    const check = this.checkUpdate(id);
    return "blocker" in check ? check.blocker : undefined;
  }

  /**
   * Bring a finished run up to date with its base branch: runs lib/update.dot (merge in the
   * base, an agent resolves conflicts, checks ⇄ fix, review) in the run's worktree and branch.
   */
  async update(id: string): Promise<void> {
    const check = this.checkUpdate(id);
    if ("blocker" in check) throw new Error(check.blocker);
    await this.withBusy(id, "an update", async () => {
      if (sandboxOf(check.run.state) !== "none") {
        const why = await this.filterBlocker();
        if (why) throw new Error(why);
      }
      // a failed update left its merge in progress: start the next one from the run's last commit
      const gitTarget = await this.gitTargetFor(check.run.state);
      if (await gitOps.mergeInProgress(gitTarget)) await gitOps.abortMerge(gitTarget);
      const again = this.checkUpdateNow(id);
      if ("blocker" in again) throw new Error(again.blocker);
      delete again.run.state.baseStatus;
      this.ensureBoardDirs();
      await this.startRunnerChecked(again.run, again.workflow, { update: true });
    });
  }

  private checkUpdate(id: string): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const busy = this.busyBlocker(id);
    if (busy) return { blocker: busy };
    return this.checkUpdateNow(id);
  }

  private checkUpdateNow(id: string): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const run = this.runs.get(id);
    if (!run) return { blocker: "Run not found" };
    const s = run.state;
    if (this.options.noGit) return { blocker: "No git in the demo: nothing to update" };
    if (s.status === "running" || s.status === "waiting") return { blocker: "The run is still active" };
    if (prUrlOf(s)) return { blocker: "The run was delivered as a pull/merge request; update it there" };
    if ((s.versions?.length ?? 0) > 0) return { blocker: "Runs with versions merge their last version; updating would mix later work into it" };
    const retry = s.status === "failed" && (inUpdate(s) || inDelivery(s));
    if (s.status !== "succeeded" && !retry) return { blocker: "Only successfully finished runs can be updated (or a failed update tried again)" };
    if (!existsSync(s.worktree)) return { blocker: `The worktree ${s.worktree} no longer exists` };
    if (!existsSync(s.workflowPath)) return { blocker: `The workflow file ${s.workflowPath} no longer exists` };
    const load = this.loadRun(s.workflowPath);
    if (!load.workflow || hasErrors(load.diagnostics)) {
      return { blocker: `Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}` };
    }
    if (!load.workflow.update) {
      const note = load.diagnostics.find((d) => d.message.startsWith(UPDATE_UNAVAILABLE));
      return { blocker: note?.message ?? `${UPDATE_UNAVAILABLE}: lib/update.dot not found` };
    }
    return { run, workflow: load.workflow };
  }

  /**
   * Check every finished run that would be merged locally against the base branch: how far
   * behind it is and what would conflict (git merge-tree, nothing is touched). The board calls
   * this after a merge and when it starts; the list shows the result.
   */
  async refreshBaseStatus(): Promise<void> {
    if (this.options.noGit) return;
    const finished = [...this.runs.values()].map((r) => r.state).filter((s) => s.status === "succeeded" && !prUrlOf(s) && !s.merged && existsSync(s.worktree));
    // merge-tree runs configured merge drivers, so a sandboxed run's base check needs safe filters too
    const filterProblem = finished.some((s) => sandboxOf(s) !== "none") ? await this.filterBlocker() : undefined;
    await Promise.all(
      finished.map(async (s) => {
        const started = Date.now();
        if (filterProblem && sandboxOf(s) !== "none") {
          if (s.status === "succeeded") delete s.baseStatus;
          return;
        }
        try {
          const { behind, conflicts } = await gitOps.baseStatus(this.repo, s.baseBranch, s.branch);
          // checks run concurrently (after every merge, when a run finishes): an older one must not
          // overwrite a newer result, nor mark a run that started updating meanwhile
          if (s.status !== "succeeded" || (s.baseStatus && s.baseStatus.checkedAt > started)) return;
          s.baseStatus = { behind, conflicts, checkedAt: started };
        } catch {
          if (s.status === "succeeded") delete s.baseStatus;
        }
      }),
    );
    this.notify();
  }

  /** Delivery sub-workflow: the repo's .board/workflows/lib/deliver-pr.dot, otherwise the bundled one */
  deliveryPath(): string {
    return deliveryPathOf(this.boardDir);
  }

  /** Can this run be delivered as a PR/MR (key p)? Otherwise returns the reason */
  deliverBlocker(id: string): string | undefined {
    const check = this.checkDelivery(id);
    return "blocker" in check ? check.blocker : undefined;
  }

  /**
   * Deliver a finished run as a pull/merge request: runs lib/deliver-pr.dot (push, open the
   * request, wait for CI ⇄ fix CI) in the run's worktree and branch, like pull_request=true would.
   */
  deliver(id: string): Promise<void> {
    const check = this.checkDelivery(id, { skipSandboxDelivery: true });
    if ("blocker" in check) throw new Error(check.blocker);
    const sandboxed = sandboxOf(check.run.state) !== "none";
    const start = async () => {
      if (sandboxed) {
        // the filter check still comes first, so a repo with unknown git programs names them
        const why = await this.filterBlocker();
        if (why) throw new Error(why);
        throw new Error(SANDBOX_DELIVERY_REFUSED);
      }
      this.ensureBoardDirs();
      await this.startRunnerChecked(check.run, check.workflow, { deliver: true });
    };
    // none needs no wait; other providers ask about availability first, and the run stays busy meanwhile
    return this.sandboxProviderOf(sandboxOf(check.run.state)) === noneProvider ? start() : this.withBusy(id, "a delivery", start);
  }

  /**
   * The rules for p: those of the run state (deliveryStateBlocker, also used for the keys), plus
   * what needs files: worktree, workflow, delivery file, and a non-empty diff. A failed delivery
   * is retried from its start (prepareDelivery), so its node may have a different ID by now.
   */
  private checkDelivery(id: string, options: { skipSandboxDelivery?: boolean } = {}): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const busy = this.busyBlocker(id);
    if (busy) return { blocker: busy };
    const run = this.runs.get(id);
    if (!run) return { blocker: "Run not found" };
    const s = run.state;
    const blocker = deliveryStateBlocker(s);
    if (blocker) return { blocker };
    if (!options.skipSandboxDelivery && sandboxOf(s) !== "none") return { blocker: SANDBOX_DELIVERY_REFUSED };
    if (!this.options.noGit && !existsSync(s.worktree)) return { blocker: `The worktree ${s.worktree} no longer exists` };
    // asked from git like pull_request=true does (state.diff may be stale); the demo has no git
    const noChanges = `The run has no changes against ${s.baseBranch}: nothing to create a pull/merge request for`;
    if (this.options.noGit) {
      if (s.diff?.files === 0) return { blocker: noChanges };
    } else {
      try {
        if (!gitOps.hasCommittedChangesSync(this.hostGitTargetFor(s), s.baseBranch)) return { blocker: noChanges };
      } catch {
        // undecided: pr-create.sh refuses an empty branch anyway
      }
    }
    if (!existsSync(s.workflowPath)) return { blocker: `The workflow file ${s.workflowPath} no longer exists` };
    const load = this.loadRun(s.workflowPath);
    if (!load.workflow || hasErrors(load.diagnostics)) {
      return { blocker: `Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}` };
    }
    const why = deliveryUnavailableReason(load);
    if (why) return { blocker: `${DELIVERY_UNAVAILABLE}: ${why}` };
    return { run, workflow: load.workflow };
  }

  /** The provider of that name, or an error naming the known ones */
  private sandboxProviderOf(id: string): SandboxProvider {
    const provider = this.providersById.get(id);
    if (!provider) throw new Error(sandboxUnavailableMessage(id, "it is not one of the providers this agent-fab knows", this.providerIds));
    return provider;
  }

  /**
   * Why a run cannot start with this sandbox provider (undefined: it can): the provider is not
   * available on this machine or is not known, or the repo uses reftable (whose branches cannot
   * be protected one by one). No fallback to none.
   */
  async sandboxBlocker(id: string = this.newRunSandbox): Promise<string | undefined> {
    const provider = this.providersById.get(id);
    if (!provider) return sandboxUnavailableMessage(id, "it is not one of the providers this agent-fab knows", this.providerIds);
    if (id !== "none") {
      if (this.sandboxHostNames.length > 0) {
        let why: string | undefined;
        try {
          why = provider.hostsBlocker ? provider.hostsBlocker(this.sandboxHostNames) : "this provider cannot enforce host lists";
        } catch (err) {
          why = (err as Error).message;
        }
        if (why) {
          return `The sandbox provider "${id}" cannot enforce "sandboxHosts" in .board/config.json (${this.sandboxHostNames.join(", ")}): ${why}. Remove sandboxHosts or set "sandbox" to "none".`;
        }
      }
      const reftable = await gitOps.reftableBlocker(this.repo);
      if (reftable) return reftable;
      const filter = await this.filterBlocker();
      if (filter) return filter;
    }
    let why: string | undefined;
    try {
      why = await provider.unavailable();
    } catch (err) {
      why = (err as Error).message;
    }
    return why ? sandboxUnavailableMessage(id, why, this.providerIds) : undefined;
  }

  /** The provider for a new run, throwing the message shown when it is not available */
  private async requireSandbox(id: string): Promise<SandboxProvider> {
    const blocker = await this.sandboxBlocker(id);
    if (blocker) throw new Error(blocker);
    return this.sandboxProviderOf(id);
  }

  /** A board that is stopping starts no run */
  private assertBoardRunning(): void {
    if (this.shuttingDown) throw new Error("The board is stopping");
  }

  /** After waiting for the provider, the board may be stopping or the run may have left the board */
  private assertRunCanStart(managed: ManagedRun): void {
    this.assertBoardRunning();
    if (this.runs.get(managed.state.id) !== managed) throw new Error("Run not found");
  }

  /** Start a run again with the provider recorded in its state (a resumed run keeps it, also after the setting changed) */
  private startRunnerChecked(managed: ManagedRun, workflow: Workflow, extra: { deliver?: boolean; update?: boolean; returnNotes?: string } = {}): Promise<void> {
    const id = sandboxOf(managed.state);
    const provider = this.sandboxProviderOf(id);
    this.assertRunCanStart(managed);
    // none is always available, and resumes/deliveries start at once (without a microtask gap)
    if (provider === noneProvider) {
      this.startRunner(managed, workflow, extra, provider);
      return Promise.resolve();
    }
    return this.startRunnerCheckedAsync(managed, workflow, extra, provider);
  }

  private async startRunnerCheckedAsync(
    managed: ManagedRun,
    workflow: Workflow,
    extra: { deliver?: boolean; update?: boolean; returnNotes?: string },
    provider: SandboxProvider,
  ): Promise<void> {
    const blocker = await this.sandboxBlocker(provider.id);
    this.assertRunCanStart(managed);
    if (blocker) throw new Error(blocker);
    this.startRunner(managed, workflow, extra, provider);
  }

  /** Remove the sandbox with the provider recorded in the run's state */
  private async removeSandbox(state: RunState): Promise<void> {
    const id = sandboxOf(state);
    const openings = [...(this.sandboxes.get(state.id) ?? [])];
    this.sandboxes.delete(state.id);
    this.activeSandboxes.delete(state.id);
    await this.stopSandboxOpenings(state.id, openings);
    const provider = this.providersById.get(id);
    if (!provider) {
      this.log(`could not remove sandbox of run ${state.id}: unknown sandbox provider "${id}"`);
      try {
        removePrivateRunDirs(state.repo, state.id);
      } catch (err) {
        this.log(`could not remove private directories of run ${state.id}: ${(err as Error).message}`);
      }
      return;
    }
    await provider.remove({ id: state.id }).catch((err: Error) => this.log(`could not remove sandbox of run ${state.id}: ${err.message}`));
    if (id !== "none") {
      try {
        removePrivateRunDirs(state.repo, state.id);
      } catch (err) {
        // the run is closed all the same; the daemon log names the path that stayed
        this.log(`could not remove private directories of run ${state.id}: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Prepare a run's sandbox: for any provider but none, create its private home and temporary
   * directory, prepare the agent settings there and collect the host paths the sandbox may read
   * and may write in `.git`.
   */
  private sandboxRunFor(state: RunState, provider: SandboxProvider): SandboxRun {
    const killGrace = this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {};
    if (provider.id === "none") return { id: state.id, worktree: state.worktree, ...killGrace };
    const dirs = ensurePrivateRunDirs(state.repo, state.id);
    const read = new Set<string>();
    const tools = new Set<string>();
    const agentNetworks: Record<string, SandboxNetworkRules> = {};
    for (const path of this.sandboxReadPaths) read.add(resolveSandboxReadPath(path, state.repo));
    for (const backend of this.backends) {
      backend.prepareSandbox?.(dirs.home);
      for (const path of backend.sandboxRead?.() ?? []) read.add(path);
      for (const tool of backend.sandboxTools?.() ?? []) tools.add(tool);
      const network = backend.sandboxNetwork?.();
      if (network) agentNetworks[backend.id] = network;
    }
    return {
      id: state.id,
      worktree: state.worktree,
      repo: state.repo,
      home: dirs.home,
      tmpdir: dirs.tmpdir,
      sandboxEnv: this.sandboxEnvNames,
      sandboxRead: [...read],
      ...(this.sandboxHostNames.length > 0 ? { sandboxHosts: this.sandboxHostNames } : {}),
      ...(tools.size > 0 ? { sandboxTools: [...tools] } : {}),
      ...(Object.keys(agentNetworks).length > 0 ? { agentNetworks } : {}),
      git: gitOps.sandboxGitPaths(state.repo, state.worktree),
      ...killGrace,
    };
  }

  /** Open a run's sandbox once and share it between the runner and host-side git */
  private sandboxFor(state: RunState, provider: SandboxProvider = this.sandboxProviderOf(sandboxOf(state))): Promise<Sandbox> {
    if (provider.id === "none") return provider.open(this.sandboxRunFor(state, provider));
    const existing = this.activeSandboxes.get(state.id);
    if (existing) return existing;
    const pending = Promise.resolve().then(() => provider.open(this.sandboxRunFor(state, provider)));
    this.activeSandboxes.set(state.id, pending);
    const list = this.sandboxes.get(state.id);
    if (list) list.push(pending);
    else this.sandboxes.set(state.id, [pending]);
    void pending.catch(() => {
      const entries = this.sandboxes.get(state.id);
      if (entries) this.sandboxes.set(state.id, entries.filter((entry) => entry !== pending));
      if (this.activeSandboxes.get(state.id) === pending) this.activeSandboxes.delete(state.id);
    });
    return pending;
  }

  /** Stop the given sandboxes of a run; true when at least one had processes to stop */
  private async stopSandboxOpenings(id: string, openings: readonly Promise<Sandbox>[]): Promise<boolean> {
    let stopped = false;
    await Promise.all(
      openings.map(async (opening) => {
        const sandbox = await opening.catch(() => undefined);
        if (!sandbox?.stopAll) return;
        stopped = true;
        await sandbox.stopAll().catch((err: Error) => this.log(`could not stop sandbox processes of run ${id}: ${err.message}`));
      }),
    );
    return stopped;
  }

  /** Stop every sandbox opened for a run, including ones replaced by a restarted runner */
  private stopRunSandboxes(id: string): Promise<boolean> {
    return this.stopSandboxOpenings(id, [...(this.sandboxes.get(id) ?? [])]);
  }

  /** Where git of a run runs: on the host worktree for none, or in its sandbox with refs in the main repo */
  private async gitTargetFor(state: RunState, provider: SandboxProvider = this.sandboxProviderOf(sandboxOf(state))): Promise<gitOps.GitTarget> {
    const sandboxed = provider.id !== "none";
    const target = { repo: state.repo, worktree: state.worktree, branch: state.branch, id: state.id, sandboxed };
    if (!sandboxed) return target;
    return { ...target, sandbox: await this.sandboxFor(state, provider) };
  }

  /** A git target for host-only checks (no sandbox needed): branch checks for sandboxed runs, worktree for none */
  private hostGitTargetFor(state: RunState): gitOps.GitTarget {
    return { repo: state.repo, worktree: state.worktree, branch: state.branch, id: state.id, sandboxed: sandboxOf(state) !== "none" };
  }

  /** Commit pending changes of a run inside its sandbox (or worktree for none); true if it committed */
  async commitPending(id: string, message: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || this.options.noGit || !existsSync(run.state.worktree)) return false;
    return gitOps.commitAll(await this.gitTargetFor(run.state), message);
  }

  /** Why sandboxed host operations cannot run now because of the repo's git filter/merge/diff config (undefined: okay) */
  async filterBlocker(): Promise<string | undefined> {
    return gitOps.sandboxFilterBlocker(this.repo, this.sandboxFilters);
  }

  /** Report sandboxEnv names whose variable is not set on the host once in the run's log */
  private reportMissingSandboxEnv(managed: ManagedRun): void {
    const state = managed.state;
    const missing = missingSandboxEnv(this.sandboxEnvNames);
    const already = new Set(state.sandboxEnvMissing ?? []);
    const fresh = missing.filter((name) => !already.has(name));
    if (fresh.length === 0) return;
    state.sandboxEnvMissing = [...(state.sandboxEnvMissing ?? []), ...fresh];
    this.appendLog(managed, {
      t: Date.now(),
      nodeId: state.currentNode ?? "",
      kind: "info",
      text: `Sandbox: variables named in sandboxEnv are not set on the host, not passed: ${fresh.join(", ")}`,
    });
  }

  /** Tell once in the run's log when sandboxHosts is ["*"], so every host is reachable */
  private reportAllSandboxHosts(managed: ManagedRun): void {
    if (!this.sandboxHostNames.includes("*")) return;
    const text = "Sandbox: sandboxHosts is [\"*\"], so every process of the run may reach every host (all hosts)";
    if (managed.log.some((entry) => entry.text === text)) return;
    this.appendLog(managed, { t: Date.now(), nodeId: "", kind: "info", text });
  }

  /** Tell once in the run's log when a bare loopback host lets every process reach every server on this machine */
  private reportLocalBindingHost(managed: ManagedRun): void {
    const local = this.sandboxHostNames.find(opensLocalBinding);
    if (!local) return;
    const text = `Sandbox: sandboxHosts names ${local} without a port, which gives allowLocalBinding, so every process of the run reaches every server on this machine (also a database or another agent on 127.0.0.1)`;
    if (managed.log.some((entry) => entry.text === text)) return;
    this.appendLog(managed, { t: Date.now(), nodeId: "", kind: "info", text });
  }

  /** Tell once in the run's log that opencode reaches every server on this machine under srt */
  private reportOpencodeLocalBinding(managed: ManagedRun, workflow: Workflow): void {
    const opencode = this.backends.find((backend) => backend.id === "opencode");
    const network = opencode?.sandboxNetwork?.();
    if (!network?.allowLocalBinding) return;
    // include the attached delivery and update: any stage of the run may use opencode
    const usesOpencode = [...workflow.nodes.values()].some(
      (node) => isLlmNode(node) && (agentOf(node.attrs, graphAttrs(workflow, node)) ?? this.defaultAgent) === "opencode",
    );
    if (!usesOpencode) return;
    const text =
      "Sandbox: opencode gets allowLocalBinding because it does not start without it, so opencode reaches every server on this machine (also a database or another agent on 127.0.0.1)";
    if (managed.log.some((entry) => entry.text === text)) return;
    this.appendLog(managed, { t: Date.now(), nodeId: "", kind: "info", text });
  }

  /** Start the runner for a run and connect it to persistence, diff and log */
  private startRunner(managed: ManagedRun, workflow: Workflow, extra: { deliver?: boolean; update?: boolean; returnNotes?: string } = {}, provider: SandboxProvider = this.sandboxProviderOf(sandboxOf(managed.state))): void {
    const state = managed.state;
    if (provider.id !== "none") {
      this.reportMissingSandboxEnv(managed);
      this.reportAllSandboxHosts(managed);
      this.reportLocalBindingHost(managed);
      this.reportOpencodeLocalBinding(managed, workflow);
      // each runner opens a fresh sandbox; the old one stays recorded so closing stops its processes too
      this.activeSandboxes.delete(state.id);
    }
    const executors = this.options.executors?.(state) ?? createLocalExecutors({
      backends: this.backends,
      sandbox: () => this.sandboxFor(state, provider),
      git: () => this.gitTargetFor(state, provider),
    });
    let lastHistoryLength = 0;
    const runner = new WorkflowRunner(workflow, state, executors, {
      onChange: (s) => {
        this.schedulePersist(s);
        if (s.history.length !== lastHistoryLength || s.finishedAt) {
          lastHistoryLength = s.history.length;
          void this.refreshDiff(s);
        }
        this.notify();
      },
      onLog: (entry) => this.appendLog(managed, entry),
      // from git, not from state.diff: that is refreshed asynchronously and may be stale at the exit
      ...(this.options.noGit ? {} : { hasChanges: () => gitOps.hasCommittedChanges(this.hostGitTargetFor(state), state.baseBranch) }),
      ...(this.options.abortGraceMs !== undefined ? { abortGraceMs: this.options.abortGraceMs } : {}),
      ...extra,
    });
    managed.runner = runner;
    this.persistNow(state);
    this.notify();
    const runPromise = runner.run();
    managed.finished = runPromise.then(
      (final) => {
        if (!this.shuttingDown) {
          this.logFiles.get(final.id)?.flush();
          this.persistNow(final);
          void this.refreshDiff(final);
          // a finished run is checked against its base right away, so its line says whether m merges it
          if (final.status === "succeeded") void this.refreshBaseStatus();
          this.notify();
        }
        return final;
      },
      () => managed.state,
    );
    void managed.finished;
  }

  /** Interrupted runs that can be resumed (for the prompt on start) */
  resumable(): RunState[] {
    return this.list().filter((s) => s.status === "interrupted" && this.resumeBlocker(s.id) === undefined);
  }

  private appendLog(run: ManagedRun, entry: LogEntry): void {
    this.logFiles.get(run.state.id)?.append(entry);
    this.addLogEntry(run, entry);
    this.notify();
  }

  /** Add one entry to the run's in-memory log (also used to replay the saved log on a restart) */
  private addLogEntry(run: ManagedRun, entry: LogEntry): void {
    appendLogEntry(run.log, entry);
    const dropped = trimLog(run.log);
    if (dropped > 0) run.logDropped = (run.logDropped ?? 0) + dropped;
  }

  private async refreshDiff(state: RunState): Promise<void> {
    if (this.options.noGit || !existsSync(state.worktree)) return;
    try {
      state.diff = await gitOps.diffStat(this.hostGitTargetFor(state), state.baseBranch, { commitPending: false });
      this.notify();
    } catch {
      // worktree may already be removed, or the sandbox could not be opened
    }
  }

  answer(id: string, answer: QuestionAnswer): boolean {
    const run = this.runs.get(id);
    const pending = run?.state.pending;
    if (!run?.runner || !pending) return false;
    return run.runner.answer(pending.id, answer);
  }

  async steer(id: string, text: string, mode: "steer" | "followUp" = "steer"): Promise<boolean> {
    const runner = this.runs.get(id)?.runner;
    if (!runner) return false;
    return mode === "steer" ? runner.steer(text) : runner.followUp(text);
  }

  canSteer(id: string): boolean {
    return this.runs.get(id)?.runner?.canSteer() ?? false;
  }

  async cancel(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (run) await this.cancelRun(run);
  }

  /**
   * Cancel a run and wait until it has ended and all its sandbox processes are gone: the runner
   * closes its sessions/commands, and stopping the sandbox also unblocks an agent still starting
   * or a git command in the worktree.
   */
  private async cancelRun(managed: ManagedRun): Promise<void> {
    const cancelling = managed.runner?.cancel();
    const stoppedSandbox = await this.stopRunSandboxes(managed.state.id);
    await cancelling;
    if (stoppedSandbox && managed.finished) await managed.finished.catch(() => undefined);
    // a stopped sandbox rejects new processes: the next diff or commit opens a fresh one
    if (stoppedSandbox) this.activeSandboxes.delete(managed.state.id);
  }

  /** Soft stop: stop after the current version */
  requestStop(id: string): boolean {
    const run = this.runs.get(id);
    if (!run?.runner || (run.state.status !== "running" && run.state.status !== "waiting")) return false;
    run.runner.requestStop();
    return true;
  }

  /** Change the time budget: absolute ("30m") or relative ("+15m", "-5m") */
  setBudget(id: string, spec: string): number {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run not found");
    const next = nextBudget(run.state.budgetMs, spec);
    if (run.runner && (run.state.status === "running" || run.state.status === "waiting")) run.runner.setBudget(next);
    else run.state.budgetMs = next;
    this.persistNow(run.state);
    this.notify();
    return next;
  }

  /** A run's changes against its base branch; forApply: as a patch for git apply */
  async diff(id: string, forApply = false): Promise<string> {
    const run = this.runs.get(id);
    if (!run) return "";
    if (this.options.noGit) return "(demo: no git)";
    if (!existsSync(run.state.worktree)) return "(worktree no longer exists)";
    return gitOps.diffText(await this.gitTargetFor(run.state), run.state.baseBranch, forApply);
  }

  /** Merge the run branch into the base branch and remove the worktree along with the branch */
  /**
   * What gets merged: for runs with versions the last published version
   * (later, unpublished work is left out), otherwise the whole run branch.
   */
  mergeTarget(id: string): { ref: string; label: string } | undefined {
    const s = this.runs.get(id)?.state;
    return s ? mergeTargetOf(s) : undefined;
  }

  /**
   * Must the run be brought up to date before m merges it? The base branch moved since the run
   * started, so its checks and review did not see what landed meanwhile; with conflicts, m could
   * not merge it at all. Runs with versions merge their version as it was (no update).
   */
  async needsUpdate(id: string): Promise<{ behind: number; conflicts: string[] } | undefined> {
    const s = this.runs.get(id)?.state;
    if (!s || this.options.noGit || (s.versions?.length ?? 0) > 0 || !existsSync(s.worktree)) return undefined;
    if (sandboxOf(s) !== "none") {
      const why = await this.filterBlocker();
      if (why) throw new Error(why);
    }
    const started = Date.now();
    const status = await gitOps.baseStatus(this.repo, s.baseBranch, s.branch);
    s.baseStatus = { ...status, checkedAt: started };
    this.notify();
    return status.behind > 0 ? status : undefined;
  }

  /** Merge allowed? Successful runs always, finished runs with a published version too */
  mergeBlocker(id: string): string | undefined {
    const busy = this.busyBlocker(id);
    if (busy) return busy;
    const s = this.runs.get(id)?.state;
    return s ? mergeStateBlocker(s) : "Run not found";
  }

  /** Does the board work with git (worktrees on disk)? The demo does not */
  get usesGit(): boolean {
    return !this.options.noGit;
  }

  async merge(id: string): Promise<string | undefined> {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run not found");
    const blocker = this.mergeBlocker(id);
    if (blocker) throw new Error(blocker);
    let notice: string | undefined;
    await this.withBusy(id, "a merge", async () => {
      const s = run.state;
      const target = this.mergeTarget(id)!;
      const sandboxed = sandboxOf(s) !== "none";
      if (sandboxed) {
        const why = await this.filterBlocker();
        if (why) throw new Error(why);
      }
      if (!this.options.noGit) {
        const exists = existsSync(s.worktree);
        const gitTarget = exists ? await this.gitTargetFor(s) : this.hostGitTargetFor(s);
        // a failed update leaves its merge of the base half done in the worktree: finish or abort it first
        if (exists && (await gitOps.mergeInProgress(gitTarget))) {
          throw new Error(
            `The worktree ${s.worktree} has an unfinished merge of ${s.baseBranch} (the update stopped at conflicts). ` +
              `Resolve and commit it there, or abort it with git merge --abort, then m again; or u to let an agent try again`,
          );
        }
        // without versions the whole branch is merged, so commit pending changes first (in the sandbox)
        if (!s.versions?.length && exists) await gitOps.commitAll(gitTarget, `agent-fab(${s.id}): final changes`);
        const what = s.versions?.length ? `, ${target.label}` : "";
        const message = `agent-fab: ${s.title} (${s.workflowName}, run ${s.id}${what})`;
        // a base checked out in the repo is merged there, so the checkout follows; any other branch
        // without a checkout (its worktree, if it has one elsewhere, refuses)
        const head = await gitOps.currentBranch(this.repo).catch(() => undefined);
        const safety = { noHooks: sandboxed, sandboxed };
        if (head === s.baseBranch) await gitOps.mergeRun(this.repo, target.ref, s.baseBranch, message, safety);
        else await gitOps.mergeIntoBranch(this.repo, target.ref, s.baseBranch, message, safety);
        await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true, safety);
        if (sandboxed) {
          notice = `Hooks of the repo were left out: a sandboxed run's hooks are never run; ${target.label} merged into ${s.baseBranch}`;
          this.appendLog(run, { t: Date.now(), nodeId: "", kind: "info", text: notice });
        }
      }
      await this.removeSandbox(s);
      s.merged = true;
      s.closed = "merged";
      this.logFiles.get(id)?.close();
      this.logFiles.delete(id);
      this.persistNow(s);
      this.runs.delete(id);
      this.notify();
      // the base moved: the other finished runs are now behind it, maybe in conflict
      void this.refreshBaseStatus();
    });
    return notice;
  }

  /**
   * Discard a run: delete worktree and branch (finished runs only). `delivered`: the same clean-up
   * for a run whose pull/merge request was merged (its ticket is done in the base branch); the
   * request and the pushed branch on the forge are not touched.
   */
  async discard(id: string, as: "discarded" | "delivered" = "discarded"): Promise<void> {
    const run = this.runs.get(id);
    if (!run) return;
    const busy = this.busyBlocker(id);
    if (busy) throw new Error(busy);
    const s = run.state;
    if (s.status === "running" || s.status === "waiting") throw new Error("Cancel active runs first (x)");
    await this.withBusy(id, "a discard", async () => {
      if (!this.options.noGit) {
        const safety = { noHooks: sandboxOf(s) !== "none" };
        await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true, safety);
        await gitOps.deleteTags(this.repo, `run/${s.id}/`, safety).catch(() => []);
      }
      await this.removeSandbox(s);
      s.merged = true; // no longer shown
      s.closed = as;
      const logFile = this.logFiles.get(id);
      if (as === "discarded") logFile?.remove();
      else logFile?.close();
      this.logFiles.delete(id);
      this.persistNow(s);
      this.runs.delete(id);
      this.notify();
    });
  }

  /** Stop every sandbox still recorded for a run, including finished runs with a pending close */
  private async stopSandboxes(): Promise<void> {
    await Promise.all([...this.sandboxes.keys()].map((id) => this.stopRunSandboxes(id)));
  }

  /** On quit: cancel active runs and save them as interrupted */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    const all = [...this.runs.values()];
    const active = all.filter((r) => r.state.status === "running" || r.state.status === "waiting");
    await Promise.all(active.map((r) => this.cancelRun(r)));
    // also a finished run may still have a timeout close or a detached descendant in its sandbox
    await this.stopSandboxes();
    await Promise.all(all.map((r) => r.runner?.waitForCloses().catch(() => {})));
    for (const r of this.runs.values()) {
      if (active.includes(r)) markInterrupted(r.state);
      this.logFiles.get(r.state.id)?.close();
      this.persistNow(r.state);
    }
    this.logFiles.clear();
    this.unlock();
  }
}
