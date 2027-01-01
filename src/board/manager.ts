// RunManager: creates runs (worktree + state), starts the runners, stores the state under
// .board/runs/<id>.json and the log under .board/runs/<id>.log.jsonl, and keeps the live logs for watch.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, appendFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowRunner } from "../engine/runner.ts";
import { DELIVERY_NODE_KEY, SANDBOX_DELIVERY_REFUSED, UPDATE_NODE_KEY, createRunState, deliveryStateBlocker, inDelivery, inUpdate, mergeStateBlocker, prUrlOf, resumableStatus, boxGoneMessage, sandboxOf, sandboxPullRequestRefused, worktreeNoBoxMessage } from "../engine/state.ts";
import { SetupError, type AgentBackend, type Executors, type LogEntry, type QuestionAnswer, type RunState } from "../engine/types.ts";
import { describeLfs, missingLfs, takeCommits, takeLfs } from "../exec/box-git.ts";
import { type CopiedFiles, assertNewFolder, copyFilesFromBox } from "../exec/box-files.ts";
import * as gitOps from "../exec/git.ts";
import { writeFileAtomic } from "./atomic.ts";
import { appendLogEntry, type Board, trimLog } from "./board.ts";
import { RunLogFile, logFileOf, readLogFile } from "./log-file.ts";
import { type LockInfo, acquireLock } from "./lock.ts";
import { createLocalExecutors, pickBackend } from "../exec/local.ts";
import { createBuiltinBackends } from "../exec/agents.ts";
import { DEFAULT_LIMITS, parseMemory } from "../exec/sandbox-env.ts";
import { isLoopbackHost, splitHostAndPort } from "../exec/sandbox-hosts.ts";
import {
  missingSandboxEnv,
  noneProvider,
  REMOVED_SANDBOX_PROVIDERS,
  removedRunSandboxMessage,
  removedSandboxMessage,
  sandboxProviders as builtinSandboxProviders,
  sandboxUnavailableMessage,
  type BoxProvider,
  type Sandbox,
  type SandboxLimits,
  type SandboxNetworkRules,
  type SandboxProcess,
  type SandboxProvider,
  type SandboxRun,
} from "../exec/sandbox.ts";
import { readBoardConfig } from "./config.ts";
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

/** A run's open sandbox and how many work in it: its runner, a diff, a commit */
interface OpenSandbox {
  runId: string;
  opening: Promise<Sandbox>;
  users: number;
  /** Aborts opening the sandbox when it is closed while the provider still prepares or waits */
  controller: AbortController;
  /** Set once it is being closed, so it takes no new users; resolves whether the provider can stop one (Sandbox.stopAll) */
  closing?: Promise<boolean>;
  /** Resolves when it is closed, or could not be opened */
  closed: PromiseWithResolvers<void>;
}

/** A shell in a run's box; `exit` and `stop` also wait until it is noted what the shell left open there */
export type RunShell = Pick<SandboxProcess, "stdin" | "stdout" | "stderr" | "exit" | "stop">;

/** One user of a run's sandbox (see RunManager.useSandbox) */
interface SandboxUse {
  sandbox(): Promise<Sandbox>;
  git(): Promise<gitOps.GitTarget>;
  /** If it was opened: take the run's commits out of the box and note whether something else is open in it. Never rejects */
  settle(): Promise<void>;
  /** Done with it; resolves when the sandbox is closed, or at once while others use it. Never rejects */
  done(): Promise<void>;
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
  // one that lost its box says why
  if (!state.lost) state.error = "agent-fab was quit while the run was active";
  state.status = "interrupted";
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

/** Agent backend ids the LLM nodes of a workflow (including attached delivery and update) may use */
function workflowAgents(workflow: Workflow, defaultAgent: string | undefined): string[] {
  const agents = new Set<string>();
  for (const node of workflow.nodes.values()) {
    if (!isLlmNode(node)) continue;
    const agent = agentOf(node.attrs, graphAttrs(workflow, node)) ?? defaultAgent;
    if (agent) agents.add(agent);
  }
  return [...agents];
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
  /** Driver names from .board/config.json sandboxFilters allowed to run on the host for sandboxed runs */
  private readonly sandboxFilters: readonly string[];
  /** Hosts from .board/config.json sandboxHosts every process of a run may reach */
  private readonly sandboxHostNames: readonly string[];
  /** What a sandboxed run may take, from .board/config.json sandboxMemory and sandboxCpus */
  private readonly sandboxLimits: SandboxLimits;
  /** Runs off the board whose box could not be deleted (loadPersisted found them); checkBoxes tries again */
  private readonly leftBoxes: RunState[] = [];
  /** The last look of each sandbox provider for boxes of runs that are gone: true when it could be asked */
  private readonly leftLooks = new Map<string, Promise<boolean>>();
  /** Runs that lost their box and are about to go on by themselves, with what cancels that try */
  private readonly goingOn = new Map<string, AbortController>();
  /** The open sandboxes of all runs: opened when something needs one, closed when nothing does (none has no entry) */
  private readonly sandboxes = new Set<OpenSandbox>();
  /** How many shells are open in a run's box, by run; until the last one ends, something may change there */
  private readonly openShells = new Map<string, number>();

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
    this.sandboxFilters = config.sandboxFilters ?? [];
    this.sandboxHostNames = config.sandboxHosts ?? [];
    this.sandboxLimits = {
      memory: (config.sandboxMemory && parseMemory(config.sandboxMemory)) || DEFAULT_LIMITS.memory,
      cpus: config.sandboxCpus ?? DEFAULT_LIMITS.cpus,
    };
    if (options.sandboxProvider) {
      this.newRunSandbox = options.sandboxProvider.id;
    } else if (options.sandbox !== undefined) {
      if (REMOVED_SANDBOX_PROVIDERS.includes(options.sandbox)) {
        throw new Error(removedSandboxMessage(options.sandbox));
      }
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
  busyBlocker(id: string): string | undefined {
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
    this.leftBoxes.length = 0;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".json")) continue;
      const path = join(dir, file);
      try {
        const state = JSON.parse(readFileSync(path, "utf8")) as RunState;
        if (!state || typeof state !== "object" || typeof state.id !== "string") throw new Error("not a run state");
        if (state.merged) {
          if (state.box?.left) this.leftBoxes.push(state);
          continue;
        }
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
      const wanted = ["/.board/runs/", "/.board/sessions/", "/.board/auto/", "/.board/lock", "/.board/lock.takeover", "/.board/daemon.log"];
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
   * Start a run of the workflow in a new worktree, or in a box with only a branch here. `base`: the branch it starts from and merges into;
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
    const sandbox = await this.requireSandbox(this.newRunSandbox, base);
    // the board may have stopped while the provider was asked: create no worktree and start no runner
    this.assertBoardRunning();
    if (bool(workflow.attrs, "pull_request") && sandbox.id !== "none") {
      throw new Error(sandboxPullRequestRefused(sandbox.id));
    }
    const agentBlocker = await sandbox.agentBlocker?.(workflowAgents(workflow, this.defaultAgent));
    this.assertBoardRunning();
    if (agentBlocker) throw new Error(agentBlocker);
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
    // a provider that keeps the files gets no folder on the host, only the branch
    const inBox = sandbox.keepsFiles === true && !this.options.noGit;
    let worktree = this.repo;
    let baseBranch = base ?? "main";
    if (!this.options.noGit) {
      if (!(await gitOps.hasCommits(this.repo))) throw new Error("The repo has no commit yet; please create an initial commit first");
      if (base === undefined) baseBranch = await gitOps.currentBranch(this.repo);
      else if (!(await gitOps.branchExists(this.repo, base))) throw new Error(`The base branch "${base}" does not exist`);
      if (inBox) {
        await gitOps.createRunBranch(this.repo, branch, baseBranch);
      } else {
        const dir = this.worktreeDir;
        if (dir) {
          if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`The worktree directory is a file, not a directory: ${dir}`);
          mkdirSync(dir, { recursive: true });
        }
        worktree = gitOps.worktreePathFor(this.repo, id, dir);
        await gitOps.createWorktree(this.repo, worktree, branch, baseBranch, baseNoHooks ? { noHooks: true } : {});
      }
    }

    const state = createRunState({
      id,
      title,
      workflow,
      workflowPath: resolve(workflowPath),
      repo: this.repo,
      repoName: this.repoName,
      ...(inBox ? {} : { worktree }),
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

  /** Why an open run from a removed sandbox provider cannot go on: undefined for other runs */
  private removedRunBlocker(run: RunState): string | undefined {
    const id = sandboxOf(run);
    return REMOVED_SANDBOX_PROVIDERS.includes(id) ? removedRunSandboxMessage(id, run.id, run.worktree) : undefined;
  }

  /**
   * Are this run's files still there? For none the disk answers; for a box, what its provider said
   * when it was asked last (askForBox). True in the demo, which has no files.
   */
  filesThere(run: RunState): boolean {
    if (this.options.noGit) return true;
    return run.box ? !run.box.gone : existsSync(run.worktree);
  }

  /** Why nothing can go on in the run's files; `more`: what to do then, for none (a box says it itself) */
  private filesBlocker(run: RunState, more = ""): string | undefined {
    if (this.filesThere(run)) return undefined;
    return run.box ? boxGoneMessage(run) : `The worktree ${run.worktree} no longer exists${more}`;
  }

  /**
   * Ask the provider whether the run's box is still there, note the answer for filesThere, and say
   * in the run's log when it is gone. A box that was never made is not missing. Rejects when the
   * provider cannot tell. True for none, whose files need no asking.
   */
  private async askForBox(run: RunState): Promise<boolean> {
    if (!run.box?.made) return true;
    const provider = this.sandboxProviderOf(sandboxOf(run));
    const there = provider.keepsFiles === true && (await provider.exists({ id: run.id }));
    if (there === !run.box.gone) return there;
    if (there) delete run.box.gone;
    else run.box.gone = true;
    const managed = this.runs.get(run.id);
    if (managed?.state === run) {
      if (!there) this.appendLog(managed, { t: Date.now(), nodeId: "", kind: "error", text: boxGoneMessage(run) });
      this.persistNow(run);
      this.notify();
    }
    return there;
  }

  /**
   * When the board starts: look which runs lost their box while it was closed, stop what a daemon that
   * died left working in the others, and delete the boxes of merged and discarded runs that could not
   * be deleted then, and of runs that are gone.
   */
  async checkBoxes(): Promise<void> {
    const left = this.leftBoxes.splice(0);
    const check = async (run: RunState) => {
      if (!(await this.askForBox(run))) return;
      await this.stopLeftBox(run).catch((err: Error) => this.log(`could not stop what was left in the box of run ${run.id}: ${err.message}`));
    };
    await Promise.all([
      ...this.list().map((run) => check(run).catch((err: Error) => this.log(`could not ask for the box of run ${run.id}: ${err.message}`))),
      ...left.map((run) => this.removeSandbox(run)),
    ]);
    await this.removeLeftBoxes(this.newRunSandbox);
  }

  /** Nothing goes on working in the box of a run nobody works on; an opening that comes meanwhile waits */
  private async stopLeftBox(run: RunState): Promise<void> {
    const provider = this.sandboxProviderOf(sandboxOf(run));
    // an opening ends what was left before it, too
    if (!provider.keepsFiles || !provider.stopLeft || !run.box?.made || this.sandboxesOf(run.id).length > 0) return;
    const closed = Promise.withResolvers<void>();
    const stopping: OpenSandbox = { runId: run.id, users: 0, controller: new AbortController(), opening: new Promise(() => {}), closing: closed.promise.then(() => false), closed };
    this.sandboxes.add(stopping);
    try {
      await provider.stopLeft({ id: run.id });
    } finally {
      this.sandboxes.delete(stopping);
      closed.resolve();
    }
  }

  /** Once, as soon as the provider can be asked: when the board starts, or else when the first box opens */
  private async removeLeftBoxes(id: string): Promise<void> {
    const provider = this.providersById.get(id);
    if (!provider?.keepsFiles || !provider.removeLeft || this.options.noGit) return;
    // a run's file is written before its box is made
    const isKnown = (run: string) => this.runs.has(run) || existsSync(join(this.boardDir, "runs", `${run}.json`));
    const look = () =>
      provider.removeLeft!({ repo: this.repo, isKnown, log: this.log }).catch((err: Error) => {
        this.log(`could not look for boxes of runs that are gone: ${err.message}`);
        return false;
      });
    const looked = (this.leftLooks.get(id) ?? Promise.resolve(false)).then((asked) => asked || look());
    this.leftLooks.set(id, looked);
    await looked;
  }

  /** Is the run, whose box was lost, about to go on by itself? */
  recovering(id: string): boolean {
    return this.goingOn.has(id);
  }

  /** What the stage of a run works in is gone: the run is interrupted, and goes on once by itself */
  private boxLost(state: RunState, why: string): void {
    const managed = this.runs.get(state.id);
    if (managed?.state !== state || !managed.runner || this.shuttingDown) return;
    if (state.status !== "running" && state.status !== "waiting") return;
    if (!managed.runner.interrupt(`The run lost its box: ${why}`)) return;
    const trying = new AbortController();
    this.goingOn.set(state.id, trying);
    void this.goOn(managed, trying);
  }

  /** Resume a run that lost its box, which starts the gateway and Docker again; if that fails it waits for r */
  private async goOn(managed: ManagedRun, trying: AbortController): Promise<void> {
    const { state } = managed;
    const { id } = state;
    // the person may have resumed, cancelled or discarded it meanwhile
    const waits = () => !this.shuttingDown && this.runs.get(id) === managed && state.status === "interrupted" && state.lost === true && !trying.signal.aborted;
    let failed = false;
    try {
      await managed.finished;
      // the person may already be resuming or discarding it; that action does the work
      if (!waits() || this.busy.has(id)) return;
      const since = state.box?.wentOnAt;
      if (since !== undefined && !state.history.slice(since).some(({ status }) => status !== "cancelled")) {
        throw new Error("it was lost again before a stage ended");
      }
      if (state.box) state.box.wentOnAt = state.history.length;
      this.appendLog(managed, { t: Date.now(), nodeId: state.currentNode ?? "", kind: "info", text: `${state.error}. Trying once to go on` });
      await this.resumeUnless(id, trying.signal);
    } catch (err) {
      if (!waits()) return;
      failed = true;
      state.error = `${state.error}. It did not go on by itself: ${(err as Error).message}. When that is solved, resume with r`;
      this.appendLog(managed, { t: Date.now(), nodeId: state.currentNode ?? "", kind: "error", text: state.error });
    } finally {
      if (this.goingOn.get(id) === trying) this.goingOn.delete(id);
      if (!this.shuttingDown && this.runs.get(id) === managed) this.persistNow(state);
      this.notify(); // an autopilot pass waited for this
    }
    // it may still not answer, so nothing waits for this; opening the box ends what works in it, too
    if (failed) await this.stopLeftBox(state).catch(() => {});
  }

  /** Can this run be resumed? Otherwise returns the reason */
  resumeBlocker(id: string): string | undefined {
    const busy = this.busyBlocker(id);
    if (busy) return busy;
    const run = this.runs.get(id);
    if (!run) return "Run not found";
    const removed = this.removedRunBlocker(run.state);
    if (removed) return removed;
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
    const gone = this.filesBlocker(s);
    if (gone) return gone;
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
    return this.resumeUnless(id);
  }

  /** Resumes the run, unless `signal` is aborted before its runner starts */
  private resumeUnless(id: string, signal?: AbortSignal): Promise<void> {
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
    const start = () => this.startRunnerChecked(run, workflow, {}, signal);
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
    const removed = this.removedRunBlocker(run.state);
    if (removed) return removed;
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
    const gone = this.filesBlocker(s, "; discard the run with d and start the ticket again");
    if (gone) return gone;
    // a box is asked when the run is returned (commitInBox)
    if (!this.options.noGit && !s.box && gitOps.mergeInProgressSync(s.worktree)) {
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
      // changes the person made by hand are committed first and are not lost
      const message = `agent-fab(${id}): changes before return`;
      if (run.state.box) await this.commitInBox(run.state, message);
      else await this.commitPending(id, message);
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
      if (await this.hasOpenFiles(check.run.state)) {
        await this.withGit(check.run.state, async (target) => {
          if (await gitOps.mergeInProgress(target)) await gitOps.abortMerge(target);
          // the workflow merges the base in, which refuses to touch changed files
          else if (target.sandboxed) await gitOps.commitAll(target, `agent-fab(${id}): changes before update`);
        });
      }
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
    const removed = this.removedRunBlocker(run.state);
    if (removed) return { blocker: removed };
    const s = run.state;
    if (this.options.noGit) return { blocker: "No git in the demo: nothing to update" };
    if (s.status === "running" || s.status === "waiting") return { blocker: "The run is still active" };
    if (prUrlOf(s)) return { blocker: "The run was delivered as a pull/merge request; update it there" };
    if ((s.versions?.length ?? 0) > 0) return { blocker: "Runs with versions merge their last version; updating would mix later work into it" };
    const retry = s.status === "failed" && (inUpdate(s) || inDelivery(s));
    if (s.status !== "succeeded" && !retry) return { blocker: "Only successfully finished runs can be updated (or a failed update tried again)" };
    const gone = this.filesBlocker(s);
    if (gone) return { blocker: gone };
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
    const finished = [...this.runs.values()].map((r) => r.state).filter((s) => s.status === "succeeded" && !prUrlOf(s) && !s.merged && this.filesThere(s));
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
   * what needs files: the run's, workflow, delivery file, and a non-empty diff. A failed delivery
   * is retried from its start (prepareDelivery), so its node may have a different ID by now.
   */
  private checkDelivery(id: string, options: { skipSandboxDelivery?: boolean } = {}): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const busy = this.busyBlocker(id);
    if (busy) return { blocker: busy };
    const run = this.runs.get(id);
    if (!run) return { blocker: "Run not found" };
    const s = run.state;
    const removed = this.removedRunBlocker(s);
    if (removed) return { blocker: removed };
    const blocker = deliveryStateBlocker(s);
    if (blocker) return { blocker };
    if (!options.skipSandboxDelivery && sandboxOf(s) !== "none") return { blocker: SANDBOX_DELIVERY_REFUSED };
    const gone = this.filesBlocker(s);
    if (gone) return { blocker: gone };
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
   * be protected one by one). No fallback to none. `start`: a run is about to start, so the provider
   * may start what is stopped, and must have room; `run`: that run, if it had a sandbox before;
   * `base`: the branch a new run starts from, by default the one checked out in the repo.
   */
  async sandboxBlocker(id: string = this.newRunSandbox, start?: { run?: string; base?: string }): Promise<string | undefined> {
    if (REMOVED_SANDBOX_PROVIDERS.includes(id)) return removedSandboxMessage(id);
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
      const shallow = provider.keepsFiles ? await gitOps.shallowBlocker(this.repo) : undefined;
      if (shallow) return shallow;
      const run = start?.run ? this.runs.get(start.run)?.state : undefined;
      const branches = run ? [run.branch, run.baseBranch] : start?.base ? [start.base] : [];
      const drivers = await gitOps.repoDriverBlocker(this.repo, branches.length > 0 ? branches.map((name) => `refs/heads/${name}`) : ["HEAD"]);
      if (drivers) return drivers;
      const filter = await this.filterBlocker();
      if (filter) return filter;
    }
    let why: string | undefined;
    try {
      why = await provider.unavailable({ start: start !== undefined });
      if (!why && start) {
        const limits = (start.run ? this.runs.get(start.run)?.state.box?.limits : undefined) ?? this.sandboxLimits;
        return await provider.roomBlocker?.(limits, start.run);
      }
    } catch (err) {
      why = (err as Error).message;
    }
    return why ? sandboxUnavailableMessage(id, why, this.providerIds) : undefined;
  }

  /** The provider for a new run, throwing the message shown when it is not available */
  private async requireSandbox(id: string, base: string | undefined): Promise<SandboxProvider> {
    const blocker = await this.sandboxBlocker(id, base === undefined ? {} : { base });
    if (blocker) throw new Error(blocker);
    return this.sandboxProviderOf(id);
  }

  /** A board that is stopping starts no run and opens no sandbox */
  private assertBoardRunning(): void {
    if (this.shuttingDown) throw new Error("The board is stopping");
  }

  /** After waiting for the provider, the board may be stopping or the run may have left the board */
  private assertRunCanStart(managed: ManagedRun): void {
    this.assertBoardRunning();
    if (this.runs.get(managed.state.id) !== managed) throw new Error("Run not found");
  }

  /** Start a run again with the provider recorded in its state (a resumed run keeps it, also after the setting changed) */
  private startRunnerChecked(managed: ManagedRun, workflow: Workflow, extra: { deliver?: boolean; update?: boolean; returnNotes?: string } = {}, signal?: AbortSignal): Promise<void> {
    const id = sandboxOf(managed.state);
    const provider = this.sandboxProviderOf(id);
    this.assertRunCanStart(managed);
    // none is always available, and resumes/deliveries start at once (without a microtask gap)
    if (provider === noneProvider) {
      this.startRunner(managed, workflow, extra, provider);
      return Promise.resolve();
    }
    return this.startRunnerCheckedAsync(managed, workflow, extra, provider, signal);
  }

  private async startRunnerCheckedAsync(
    managed: ManagedRun,
    workflow: Workflow,
    extra: { deliver?: boolean; update?: boolean; returnNotes?: string },
    provider: SandboxProvider,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const blocker = (await this.sandboxBlocker(provider.id, { run: managed.state.id })) ?? (await provider.agentBlocker?.(workflowAgents(workflow, this.defaultAgent)));
    this.assertRunCanStart(managed);
    if (blocker) throw new Error(blocker);
    if (!(await this.askForBox(managed.state))) throw new Error(boxGoneMessage(managed.state));
    this.assertRunCanStart(managed);
    signal?.throwIfAborted();
    this.startRunner(managed, workflow, extra, provider);
  }

  /**
   * Close the run's sandboxes and delete its box, with the provider recorded in its state. The run is
   * closed all the same when that fails: its file says that the box is left, and checkBoxes tries
   * again when the board starts the next time.
   */
  private async removeSandbox(state: RunState): Promise<void> {
    const id = sandboxOf(state);
    await this.closeSandboxes(state.id);
    if (REMOVED_SANDBOX_PROVIDERS.includes(id)) return;
    if (state.box) {
      state.box.left = true;
      this.persistNow(state);
    }
    try {
      await this.sandboxProviderOf(id).remove({ id: state.id });
      if (state.box) {
        delete state.box.left;
        this.persistNow(state);
      }
    } catch (err) {
      this.log(`could not remove the sandbox of run ${state.id}${state.box ? ", trying again at the next start" : ""}: ${(err as Error).message}`);
    }
  }

  /** The agents that can run in a sandbox: the workflow's, or none when it is only for git */
  private agentsInSandbox(workflow: Workflow | undefined, gitOnly: boolean): Set<string> {
    return new Set(workflow && !gitOnly ? workflowAgents(workflow, this.defaultAgent) : []);
  }

  /**
   * Agent network rules of the backends the run uses. Under a provider with one network for the
   * whole sandbox only the workflow's agents count, and a git-only sandbox runs no agent; under
   * other providers every backend keeps its own rules as before.
   */
  private agentNetworkRules(provider: SandboxProvider, workflow: Workflow | undefined, gitOnly: boolean, state: RunState): Record<string, SandboxNetworkRules> {
    const onlyUsed = provider.singleNetworkForAllProcesses === true ? this.agentsInSandbox(workflow, gitOnly) : undefined;
    const models =
      workflow && !gitOnly ? workflowModels(workflow, { goal: state.goal, inputs: state.inputs, vars: {} }, { includeScoped: true }) : [];
    const networks: Record<string, SandboxNetworkRules> = {};
    for (const backend of this.backends) {
      if (onlyUsed && !onlyUsed.has(backend.id)) continue;
      const network = backend.sandboxNetwork?.(models.filter((ref) => (ref.agent ?? this.defaultAgent) === backend.id));
      if (network) networks[backend.id] = network;
    }
    return networks;
  }

  /** What a provider gets to open the run's box */
  private boxRunFor(state: RunState, provider: BoxProvider, gitOnly: boolean, workflow: Workflow | undefined, signal: AbortSignal): SandboxRun {
    const agentNetworks = this.agentNetworkRules(provider, workflow, gitOnly, state);
    const log = (message: string) => {
      const run = this.runs.get(state.id);
      if (run) this.appendLog(run, { t: Date.now(), nodeId: state.currentNode ?? "", kind: "info", text: message });
    };
    const logOnce = (message: string) => {
      const run = this.runs.get(state.id);
      if (run) this.logOnce(run, message, state.currentNode ?? "");
    };
    const used = this.agentsInSandbox(workflow, gitOnly);
    return {
      id: state.id,
      repo: state.repo,
      branch: state.branch,
      base: state.baseBranch,
      prepareHome: async (folder) => {
        // keys of an agent the run does not use have no business in its box
        for (const backend of this.backends) if (used.has(backend.id)) await backend.prepareSandbox?.(folder, logOnce);
      },
      sandboxEnv: this.sandboxEnvNames,
      limits: state.box?.limits ?? this.sandboxLimits,
      gitOnly,
      agents: [...used],
      ...(this.sandboxHostNames.length > 0 ? { sandboxHosts: this.sandboxHostNames } : {}),
      ...(Object.keys(agentNetworks).length > 0 ? { agentNetworks } : {}),
      // git alone says itself what went wrong
      ...(gitOnly ? {} : { onLost: (why: string) => this.boxLost(state, why) }),
      log,
      signal,
      ...this.killGrace(),
    };
  }

  private killGrace(): { killGraceMs?: number } {
    return this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {};
  }

  /**
   * Use a run's sandbox: opened when first needed and closed when the last one is done. A git-only
   * user shares an open box of the run. A runner always opens it anew: after a new agent version or a
   * changed setup.sh an open one may be the old sandbox, and opening brings the base's new commits
   * in. A box is open once at a time, so a new opening waits until the others are closed.
   */
  private useSandbox(state: RunState, provider: SandboxProvider, gitOnly = false, workflow?: Workflow): SandboxUse {
    let mine: OpenSandbox | undefined;
    const sandbox = async (): Promise<Sandbox> => {
      if (!provider.keepsFiles) return provider.open({ id: state.id, worktree: state.worktree, ...this.killGrace() });
      this.assertBoardRunning();
      const used = (mine ??= this.shareSandbox(state, provider, gitOnly, workflow));
      try {
        return await used.opening;
      } catch (err) {
        // if opening failed, the next call tries again
        if (mine === used) mine = undefined;
        // a cancelled or closed opening is not a setup error
        if (err instanceof SetupError || used.controller.signal.aborted) throw err;
        throw new SetupError((err as Error).message);
      }
    };
    return {
      sandbox,
      git: async () => {
        const target = this.hostGitTargetFor(state);
        return target.sandboxed ? { ...target, sandbox: await sandbox() } : target;
      },
      settle: async () => {
        if (mine && !mine.closing) await this.settleBox(state, mine);
      },
      done: async () => {
        const used = mine;
        mine = undefined;
        if (used && --used.users === 0) await this.closeSandbox(used);
      },
    };
  }

  /**
   * Before a box is closed: take out commits the run made itself, and note whether something in it is
   * not on the branch, so that a later diff or merge knows if it needs the box. While the run works,
   * while a shell is open in it, and when the box does not answer, the note stays: something may be open.
   */
  private async settleBox(state: RunState, opened: OpenSandbox): Promise<void> {
    if (!state.box) return;
    try {
      const target = { ...this.hostGitTargetFor(state), sandbox: await opened.opening };
      if (await takeCommits(target.sandbox, target.repo, target.branch, target)) void this.refreshDiff(state);
      const changing = () => state.status === "running" || state.status === "waiting" || this.openShells.has(state.id);
      if (changing()) return;
      const open = await gitOps.hasOpenChanges(target);
      if (changing() || open === (state.box.open === true)) return;
      if (open) state.box.open = true;
      else delete state.box.open;
      if (this.runs.get(state.id)?.state === state && !this.shuttingDown) this.persistNow(state);
    } catch (err) {
      if (!opened.closing) this.log(`could not look for open changes in the box of run ${state.id}: ${(err as Error).message}`);
    }
  }

  /** The run's open sandbox with one more user (git-only), or a new one */
  private shareSandbox(state: RunState, provider: BoxProvider, gitOnly: boolean, workflow?: Workflow): OpenSandbox {
    const others = this.sandboxesOf(state.id);
    const shared = gitOnly ? others.findLast((other) => !other.closing) : undefined;
    if (shared) {
      shared.users++;
      return shared;
    }
    const managed = this.runs.get(state.id);
    if (managed && !gitOnly && this.openShells.has(state.id)) {
      this.appendLog(managed, { t: Date.now(), nodeId: state.currentNode ?? "", kind: "info", text: "Sandbox: a shell is open in the run's box; the run goes on when it ends" });
    }
    const controller = new AbortController();
    const opened: OpenSandbox = {
      runId: state.id,
      users: 1,
      controller,
      closed: Promise.withResolvers<void>(),
      opening: Promise.all(others.map((other) => other.closed.promise)).then(async () => {
        this.assertBoardRunning();
        // closed while it waited (cancel, discard): do not start a sandbox only to stop it. A closed run
        // gets none any more: nothing would delete its box
        if (opened.closing || state.merged) throw new Error("The sandbox was stopped");
        const run = this.boxRunFor(state, provider, gitOnly, workflow, controller.signal);
        const sandbox = await provider.open(run);
        if (state.box) {
          state.box.made = true;
          state.box.limits ??= run.limits;
          if (!gitOnly) state.box.open = true;
          this.persistNow(state);
        }
        void this.removeLeftBoxes(provider.id);
        return sandbox;
      }),
    };
    this.sandboxes.add(opened);
    void opened.opening.catch(() => {
      this.sandboxes.delete(opened);
      opened.closed.resolve();
    });
    return opened;
  }

  private sandboxesOf(id: string): OpenSandbox[] {
    return [...this.sandboxes].filter((opened) => opened.runId === id);
  }

  /**
   * Close a run's sandboxes with everything that runs in them, also while they are used (cancel,
   * merge, discard); false when there was none or the provider cannot stop one.
   */
  private async closeSandboxes(id: string): Promise<boolean> {
    const stopped = await Promise.all(this.sandboxesOf(id).map((opened) => this.closeSandbox(opened)));
    return stopped.includes(true);
  }

  private closeSandbox(opened: OpenSandbox): Promise<boolean> {
    opened.closing ??= (async () => {
      opened.controller.abort();
      const sandbox = await opened.opening.catch(() => undefined);
      await sandbox?.stopAll?.().catch((err: Error) => this.log(`could not stop sandbox processes of run ${opened.runId}: ${err.message}`));
      this.sandboxes.delete(opened);
      opened.closed.resolve();
      return sandbox?.stopAll !== undefined;
    })();
    return opened.closing;
  }

  /**
   * One git action in a run's files: in the worktree on the host for none, or in the run's box. A box
   * opened for it is closed again after it, in the background.
   */
  private async withGit<T>(state: RunState, action: (target: gitOps.GitTarget) => Promise<T>): Promise<T> {
    const use = this.useSandbox(state, this.sandboxProviderOf(sandboxOf(state)), true);
    try {
      const result = await action(await use.git());
      await use.settle();
      return result;
    } finally {
      void use.done();
    }
  }

  /** A git target for what needs no open sandbox: the branch of a run in a box, the worktree for none */
  private hostGitTargetFor(state: RunState): gitOps.GitTarget {
    return {
      repo: state.repo,
      worktree: state.worktree,
      branch: state.branch,
      sandboxed: state.box !== undefined,
      baseBranch: state.baseBranch,
      log: (message) => {
        const run = this.runs.get(state.id);
        if (run?.state === state) this.logOnce(run, message);
      },
    };
  }

  /** May something of the run not be on its branch, and can it still be had? For none git in the worktree tells */
  private async hasOpenFiles(run: RunState): Promise<boolean> {
    return run.box ? run.box.open === true && (await this.askForBox(run)) : this.filesThere(run);
  }

  /** Before a return or a merge: commit what is open in the run's box; throws at an unfinished merge there */
  private async commitInBox(run: RunState, message: string): Promise<void> {
    if (!(await this.hasOpenFiles(run))) return;
    await this.withGit(run, async (target) => {
      if (await gitOps.mergeInProgress(target)) {
        throw new Error(
          `The run has an unfinished merge of ${run.baseBranch} in its box (the update stopped at conflicts). ` +
            `Resolve it there with \`agent-fab shell ${run.id}\`, or let an agent try again with u, or discard the run with d`,
        );
      }
      await gitOps.commitAll(target, message);
    });
  }

  /**
   * Before a merge of `ref`, which deletes the box: the content of all its new LFS files must be on the
   * host. What did not come out with the commits is taken now, as it may have been put right since.
   */
  private async requireLfs(run: RunState, ref: string): Promise<void> {
    const missing = await missingLfs(this.repo, ref, run.baseBranch);
    if (missing.length === 0) return;
    const there = await this.askForBox(run);
    const problems = there
      ? await this.withGit(run, (target) => takeLfs(target.sandbox!, this.repo, missing))
      : missing.map(({ files }) => ({ files, reason: "its content was only in the run's box, which is gone" }));
    if (problems.length === 0) return;
    const repair = `Put it right and merge again (a content missing in the box: write the file there with \`agent-fab shell ${run.id}\` and \`git add\` it), or discard`;
    throw new Error(
      `The host does not have the content of new LFS files of the run: ${describeLfs(problems)}. Nothing was merged${there ? " and the box is kept" : ""}. ` +
        `${there ? repair : "Discard"} the run with d and start it again`,
    );
  }

  /** A run whose box can be looked into, and its provider; throws without a box or when it is gone */
  private async boxToLookInto(id: string): Promise<{ state: RunState; provider: BoxProvider }> {
    const state = this.runs.get(id)?.state;
    if (!state) throw new Error(`Run ${id} not found`);
    if (this.options.noGit) throw new Error("The demo board has no files and no box to look into");
    const removed = this.removedRunBlocker(state);
    if (removed) throw new Error(removed);
    const provider = this.sandboxProviderOf(sandboxOf(state));
    if (!state.box || !provider.keepsFiles) throw new Error(worktreeNoBoxMessage(state));
    if (!(await this.askForBox(state))) throw new Error(boxGoneMessage(state));
    return { state, provider };
  }

  /** Is a shell open in the box of any run? */
  get shellOpen(): boolean {
    return this.openShells.size > 0;
  }

  /** Open a shell in the run's box, in its working directory; the caller reads and writes its streams */
  async openShell(id: string): Promise<RunShell> {
    const { state, provider } = await this.boxToLookInto(id);
    const use = this.useSandbox(state, provider, true);
    this.openShells.set(id, (this.openShells.get(id) ?? 0) + 1);
    const ended = () => {
      const left = this.openShells.get(id)! - 1;
      if (left > 0) this.openShells.set(id, left);
      else this.openShells.delete(id);
    };
    let proc: SandboxProcess;
    try {
      proc = (await use.sandbox()).spawn("bash", []);
    } catch (err) {
      ended();
      void use.done();
      throw err;
    }
    proc.stdin?.on("error", () => {}); // the shell ended; its exit says so
    if (!state.box!.open) {
      state.box!.open = true;
      this.persistNow(state);
    }
    const exit = proc.exit.then(async (result) => {
      ended();
      await use.settle();
      void use.done();
      return result;
    });
    return {
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      exit,
      stop: async () => {
        await proc.stop();
        await exit;
      },
    };
  }

  /** Write the run's current files into the new folder (default: next to the repo) */
  async files(id: string, folder?: string): Promise<CopiedFiles> {
    const { state, provider } = await this.boxToLookInto(id);
    const target = resolve(folder ?? join(dirname(state.repo), `${state.repoName}-files-${id}`));
    assertNewFolder(target); // before a box is opened for nothing
    const use = this.useSandbox(state, provider, true);
    try {
      return await copyFilesFromBox(await use.sandbox(), target);
    } finally {
      void use.done();
    }
  }

  /** Commit pending changes of a run in its box (or worktree for none); true if it committed */
  async commitPending(id: string, message: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || this.options.noGit) return false;
    if (!this.filesThere(run.state)) return false;
    const removed = this.removedRunBlocker(run.state);
    if (removed) throw new Error(removed);
    if (run.state.box && !(await this.hasOpenFiles(run.state))) return false;
    return this.withGit(run.state, (target) => gitOps.commitAll(target, message));
  }

  /** Why sandboxed host operations cannot run now because of the repo's git filter/merge/diff config (undefined: okay) */
  async filterBlocker(): Promise<string | undefined> {
    return gitOps.sandboxFilterBlocker(this.repo, this.sandboxFilters);
  }

  /** Say something in the run's log once; a later call with the same text does nothing */
  private logOnce(managed: ManagedRun, text: string, nodeId = ""): void {
    if (managed.log.some((entry) => entry.text === text)) return;
    this.appendLog(managed, { t: Date.now(), nodeId, kind: "info", text });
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
    this.logOnce(managed, "Sandbox: sandboxHosts is [\"*\"], so every process of the run may reach every host (all hosts)");
  }

  /** Tell once in the run's log when loopback entries with a port open nothing on the host */
  private reportLoopbackEntries(managed: ManagedRun, provider: SandboxProvider): void {
    const loopback = this.sandboxHostNames.filter((entry) => {
      const { host, port } = splitHostAndPort(entry);
      return port !== undefined && isLoopbackHost(host);
    });
    if (loopback.length === 0) return;
    this.logOnce(managed, `Sandbox: sandboxHosts names ${loopback.join(", ")} on loopback, which opens nothing on the host under ${provider.id}: localhost, 127.0.0.1 and ::1 in the sandbox are the sandbox itself`);
  }

  /** Tell once in the run's log which hosts the agents opened for the whole sandbox */
  private reportAgentHostsForWholeSandbox(managed: ManagedRun, workflow: Workflow, provider: SandboxProvider): void {
    if (!provider.singleNetworkForAllProcesses) return;
    const hosts = new Set<string>();
    const ports = new Set<number>();
    for (const network of Object.values(this.agentNetworkRules(provider, workflow, false, managed.state))) {
      for (const host of network.hosts ?? []) {
        const trimmed = host.trim();
        if (trimmed) hosts.add(trimmed);
      }
      for (const port of network.localPorts ?? []) {
        if (Number.isInteger(port) && port > 0) ports.add(port);
      }
    }
    const hostList = [...hosts].sort();
    const portList = [...ports].sort((a, b) => a - b);
    if (hostList.length === 0 && portList.length === 0) return;
    const opened = [
      ...(hostList.length > 0 ? [`hosts ${hostList.join(", ")}`] : []),
      ...(portList.length > 0 ? [`loopback ports ${portList.join(", ")} of the host`] : []),
    ];
    this.logOnce(managed, `Sandbox: ${provider.id} has one network for the whole sandbox and opens the agents' ${opened.join("; ")} for every process of the run, including command stages`);
  }

  /** Start the runner for a run and connect it to persistence, diff and log */
  private startRunner(managed: ManagedRun, workflow: Workflow, extra: { deliver?: boolean; update?: boolean; returnNotes?: string } = {}, provider: SandboxProvider = this.sandboxProviderOf(sandboxOf(managed.state))): void {
    const state = managed.state;
    if (provider.id !== "none") {
      this.reportMissingSandboxEnv(managed);
      this.reportAllSandboxHosts(managed);
      this.reportLoopbackEntries(managed, provider);
      this.reportAgentHostsForWholeSandbox(managed, workflow, provider);
    }
    const use = this.useSandbox(state, provider, false, workflow);
    const executors = this.options.executors?.(state) ?? createLocalExecutors({
      backends: this.backends,
      sandbox: use.sandbox,
      git: use.git,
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
    // at the end the sandbox is closed with the runner, unless a diff still works in it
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
    ).finally(async () => {
      if (!state.lost) await use.settle(); // a box that is lost cannot be asked
      await use.done();
    });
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
    if (this.options.noGit || !(state.box || this.filesThere(state))) return;
    try {
      state.diff = await gitOps.diffStat(this.hostGitTargetFor(state), state.baseBranch);
      this.notify();
    } catch {
      // worktree may already be removed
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

  /** A run that lost its box was cancelled before it went on by itself: it does not wait for r as an interrupted one */
  private cancelLost(state: RunState): void {
    if (state.status !== "interrupted" || this.shuttingDown) return;
    state.status = "cancelled";
    delete state.lost;
    delete state.error;
    delete state.pending;
    state.finishedAt = Date.now();
    this.persistNow(state);
    this.notify();
  }

  /**
   * Cancel a run and wait until it has ended and all its sandbox processes are gone: the runner
   * closes its sessions/commands, and stopping the sandbox also unblocks an agent still starting
   * or a git command in the worktree.
   */
  private async cancelRun(managed: ManagedRun): Promise<void> {
    const trying = this.goingOn.get(managed.state.id);
    trying?.abort();
    if (trying) this.cancelLost(managed.state);
    // the runner to wait for: once it ended, the run may be resumed and have the next one
    const { runner, finished } = managed;
    const cancelling = runner?.cancel();
    const stoppedSandbox = await this.closeSandboxes(managed.state.id);
    await cancelling;
    if (stoppedSandbox || trying) await finished?.catch(() => undefined);
    if (trying) this.cancelLost(managed.state); // the loss was still ending above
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

  /**
   * A run's changes against its base branch; forApply: as a patch for git apply. For a run in a box
   * what is on its branch, after committing what is open in the box.
   */
  async diff(id: string, forApply = false): Promise<string> {
    const run = this.runs.get(id);
    if (!run) return "";
    const removed = this.removedRunBlocker(run.state);
    if (removed) throw new Error(removed);
    if (this.options.noGit) return "(demo: no git)";
    if (run.state.box) await this.commitPending(id, `agent-fab(${id}): changes before diff`);
    else if (!this.filesThere(run.state)) return "(worktree no longer exists)";
    return gitOps.diffText(this.hostGitTargetFor(run.state), run.state.baseBranch, forApply);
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
    if (!s || this.options.noGit || (s.versions?.length ?? 0) > 0 || !this.filesThere(s)) return undefined;
    const removed = this.removedRunBlocker(s);
    if (removed) throw new Error(removed);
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
    if (!s) return "Run not found";
    return this.removedRunBlocker(s) ?? mergeStateBlocker(s);
  }

  /** Does the board work with git? The demo does not */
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
        const final = `agent-fab(${s.id}): final changes`;
        if (s.box) {
          // a published version is merged as it is, whatever else is in the box
          if (!s.versions?.length) await this.commitInBox(s, final);
        } else if (this.filesThere(s)) {
          // a failed update leaves its merge of the base half done in the worktree: finish or abort it first
          if (gitOps.mergeInProgressSync(s.worktree)) {
            throw new Error(
              `The worktree ${s.worktree} has an unfinished merge of ${s.baseBranch} (the update stopped at conflicts). ` +
                `Resolve and commit it there, or abort it with git merge --abort, then m again; or u to let an agent try again`,
            );
          }
          // without versions the whole branch is merged, so commit pending changes first
          if (!s.versions?.length) await this.commitPending(id, final);
        }
        if (s.box) await this.requireLfs(s, target.ref);
        const what = s.versions?.length ? `, ${target.label}` : "";
        const message = `agent-fab: ${s.title} (${s.workflowName}, run ${s.id}${what})`;
        // a base checked out in the repo is merged there, so the checkout follows; any other branch
        // without a checkout (its worktree, if it has one elsewhere, refuses)
        const head = await gitOps.currentBranch(this.repo).catch(() => undefined);
        const safety = { noHooks: sandboxed, sandboxed };
        if (head === s.baseBranch) await gitOps.mergeRun(this.repo, target.ref, s.baseBranch, message, safety);
        else await gitOps.mergeIntoBranch(this.repo, target.ref, s.baseBranch, message, safety);
        await this.removeFiles(s, safety);
        if (sandboxed) {
          notice = `Hooks of the repo were left out: a sandboxed run's hooks are never run; ${target.label} merged into ${s.baseBranch}`;
          this.appendLog(run, { t: Date.now(), nodeId: "", kind: "info", text: notice });
        }
      }
      s.merged = true;
      s.closed = "merged";
      await this.removeSandbox(s);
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
   * Discard a run: delete its worktree or box and its branch (finished runs only). `delivered`: the same clean-up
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
        await this.removeFiles(s, safety);
        await gitOps.deleteTags(this.repo, `run/${s.id}/`, safety).catch(() => []);
      }
      s.merged = true; // no longer shown
      s.closed = as;
      await this.removeSandbox(s);
      const logFile = this.logFiles.get(id);
      if (as === "discarded") logFile?.remove();
      else logFile?.close();
      this.logFiles.delete(id);
      this.persistNow(s);
      this.runs.delete(id);
      this.notify();
    });
  }

  /** Remove what the host has of a closed run: its branch, and its worktree unless its files are in a box */
  private async removeFiles(s: RunState, safety: gitOps.MergeSafetyOptions): Promise<void> {
    if (s.box) await gitOps.deleteBranch(this.repo, s.branch, safety).catch(() => {});
    else await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true, safety);
  }

  /** On quit: cancel active runs and save them as interrupted */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    const all = [...this.runs.values()];
    const active = all.filter((r) => r.state.status === "running" || r.state.status === "waiting");
    await Promise.all(active.map((r) => this.cancelRun(r)));
    // also a finished run may still have a sandbox: its runner is closing its sessions, or a diff is made
    await Promise.all([...this.sandboxes].map((opened) => this.closeSandbox(opened)));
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
