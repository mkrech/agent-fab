// State of a run and the interface to the executors (agent backend, shell, git).

import type { Attrs } from "../dot/parse.ts";
import type { SandboxLimits, SandboxNetworkRules } from "../exec/sandbox.ts";
import type { ModelRef } from "../workflow/models.ts";
import type { Outcome } from "../workflow/routing.ts";

export type RunStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted";

/** Phase of a node for the board column (node attribute phase, agent-fab extension) */
export type Phase = "plan" | "work" | "verify";
export const PHASES: ReadonlySet<string> = new Set<Phase>(["plan", "work", "verify"]);

export type StageStatus = Outcome | "running" | "waiting" | "cancelled";

/** A message the person sent to a running stage (steer right away or follow-up after its turn) */
export interface PersonMessage {
  mode: "steer" | "followUp";
  text: string;
}

export interface StageRecord {
  nodeId: string;
  type: string;
  label: string;
  visit: number;
  status: StageStatus;
  startedAt: number;
  endedAt?: number;
  model?: string;
  /** Short summary for the detail view (e.g. "exit 1", "[A] Accept") */
  summary?: string;
  /** Reason for the edge choice, e.g. "condition outcome=succeeded" */
  route?: string;
  next?: string;
  error?: string;
  attempts?: number;
  /** Notes the person sent the run back with (stage type "note") */
  notes?: string;
  /** Messages the person sent this stage while it ran, in full and in order */
  messages?: PersonMessage[];
}

export interface QuestionOption {
  key?: string;
  text: string;
  /** Value returned when selected */
  value: string;
}

export interface PendingQuestion {
  id: string;
  /** gate = human node of the workflow, extension = dialog of the agent (pi: of a pi extension) */
  kind: "gate" | "extension";
  /** For kind extension: the agent backend that asks */
  agent?: string;
  nodeId: string;
  title: string;
  message?: string;
  /** Output of the previous stage that helps with the decision */
  details?: string;
  /** What details is: an agent's response (Markdown) or a command's output (plain text) */
  detailsFormat?: "markdown" | "text";
  options: QuestionOption[];
  freeform: boolean;
  method?: UiRequest["method"];
  createdAt: number;
}

export interface QuestionAnswer {
  /** Selected option (value) */
  value?: string;
  /** Free text or note */
  text?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface RunStats {
  tokens: number;
  cost: number;
}

export interface DiffStat {
  files: number;
  added: number;
  removed: number;
}

/** The box of a run whose sandbox keeps the files itself; the host has only the run's branch */
export interface BoxState {
  /** It was made: from then on its files may be more than what is on the run's branch */
  made?: boolean;
  /** Something in it may not be on the run's branch: set when a runner works in it, cleared when git in the box says otherwise */
  open?: boolean;
  /** It was gone when the provider was asked last */
  gone?: boolean;
  /** The run is closed, but the box could not be deleted yet */
  left?: boolean;
  /** Length of the run's history when it last went on by itself after its box was lost: only once until a stage ends */
  wentOnAt?: number;
  /** What the box was made with; a run keeps them when sandboxMemory or sandboxCpus changes */
  limits?: SandboxLimits;
}

export interface RunState {
  id: string;
  title: string;
  workflowPath: string;
  workflowName: string;
  repo: string;
  repoName: string;
  /** The run's folder on the host; empty for a run in a box */
  worktree: string;
  /** Set for a run in a box */
  box?: BoxState;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  goal: string;
  /** Sandbox provider of the run, e.g. "none"; run files without it count as "none" */
  sandbox?: string;
  /** sandboxEnv names already reported as not set on the host in the run's log */
  sandboxEnvMissing?: string[];
  status: RunStatus;
  currentNode?: string;
  /** Current node type, for the column mapping */
  currentType?: string;
  /** phase attribute of the current node (plan, work, verify), if set */
  currentPhase?: Phase;
  /** true once the first verify node ran: phase="verify", or a command node without phase */
  verifyStarted: boolean;
  history: StageRecord[];
  visits: Record<string, number>;
  context: Record<string, unknown>;
  pending?: PendingQuestion;
  stats: RunStats;
  diff?: DiffStat;
  /** Model of the latest agent stage: what the agent reported, or the workflow's model when it does not say */
  model?: string;
  /** Agent backend of the last LLM stage */
  agent?: string;
  /** The run failed because a model call failed (quota, rate limit, expired login, network), not the work of a stage */
  modelError?: boolean;
  /** The run is interrupted because its box, or what that needs (the gateway, Docker), was gone while a stage worked */
  lost?: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  /** Off the board: merged with m, discarded with d, or done after its request was merged */
  merged?: boolean;
  /** How the run left the board (older run files only have merged) */
  closed?: "merged" | "discarded" | "delivered";
  /** Thread sessions (thread_id + fidelity=full), so a run can continue after a restart */
  threads?: Record<string, ThreadInfo>;
  /** Number of resumes after interruption, cancellation or a model error */
  resumes?: number;
  /** Time budget in ms (graph attribute budget, changeable while running) */
  budgetMs?: number;
  /** Net runtime in ms at which the current budget began (fresh budget after returning a run with versions) */
  budgetBaseMs?: number;
  /** Net runtime so far in ms, excluding pauses between interruption and resume */
  activeMs?: number;
  /** Start of the current running phase (not meaningful when persisted, set on start) */
  activeSince?: number;
  /** Soft stop: stop after the current version */
  stopRequested?: boolean;
  /** Published versions (nodes with version=true) */
  versions?: VersionRecord[];
  /**
   * How the run branch stands against its base, checked by the board for finished runs (not
   * persisted meaning: refreshed after every merge): commits of the base it lacks, and the files
   * that would conflict. behind > 0 means m first brings the run up to date (u).
   */
  baseStatus?: { behind: number; conflicts: string[]; checkedAt: number };
}

export interface VersionRecord {
  n: number;
  tag: string;
  commit: string;
  nodeId: string;
  at: number;
  /** Net runtime at publication */
  elapsedMs: number;
}

export interface ThreadInfo {
  /** What the agent needs to continue the session after a restart (pi: its session file) */
  resume?: string;
  /** Index in history of this thread's last stage */
  lastIndex: number;
  /** What its session had used when it last reported */
  stats?: RunStats;
}

export type LogKind = "text" | "thinking" | "tool" | "tool_end" | "info" | "error" | "user" | "command";

export interface LogEntry {
  t: number;
  nodeId: string;
  kind: LogKind;
  text: string;
  /** For text deltas: append to the previous entry of the same kind */
  append?: boolean;
}

export interface UiRequest {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface UiResponse {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface LlmSessionOptions {
  runId: string;
  nodeId: string;
  kind: "agent" | "prompt";
  /** Agent backend (agent attribute); undefined: the default */
  agent?: string;
  /** The node's and the graph's attributes, for the backend's own ones (pi.extensions, …) */
  attrs?: { node: Attrs; graph: Attrs };
  cwd: string;
  model?: string;
  provider?: string;
  thinking?: string;
  /**
   * Continue an existing session (after a restart): the resume token a backend reported. It may
   * come from another backend (the workflow changed); a backend ignores tokens it does not know.
   */
  resume?: string;
  /** What the session to continue had used, for a backend that counts anew after a restart */
  used?: RunStats;
  /** Additional environment variables for the agent process (AGENT_FAB_RUN_ID, AGENT_FAB_BASE_BRANCH, …) */
  env?: Record<string, string>;
  sessionName: string;
  /** A host the sandbox refused during this stage (host and port) */
  onRefusedHost?: (host: string, port: number) => void;
  onLog: (entry: Omit<LogEntry, "t" | "nodeId">) => void;
  /** The session's total so far; for a continued one with what it had used before */
  onStats: (stats: RunStats) => void;
  onUiRequest: (request: UiRequest) => Promise<UiResponse>;
}

export interface LlmResult {
  text: string;
  aborted: boolean;
}

/**
 * The model call itself failed (auth, quota, unknown model …), not the work of the stage.
 * Routing on_failure does not help here, so the run stops after the node's retries.
 */
export class ModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelError";
  }
}

/**
 * The run's box cannot be used, e.g. a program it needs is missing: the run fails at once,
 * without a retry and whatever edges the workflow has for a failed stage.
 */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export interface LlmSession {
  /** Token to continue this session after a restart (pi: its session file), if the agent has one */
  readonly resume?: string;
  /** true if a saved session was actually continued */
  readonly resumed?: boolean;
  /** The backend's own settings of this session for the log, empty for its defaults (pi: "no MCP") */
  readonly settings?: string;
  /** The model the session really uses as the agent names it (provider/model), if the agent told */
  readonly model?: string;
  /** Ask the agent again which model it uses if it reports changes on request (pi: get_state) */
  refreshModel?(): Promise<void>;
  prompt(text: string): Promise<LlmResult>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

export interface CommandOptions {
  cwd: string;
  script: string;
  language: "shell" | "python";
  timeoutMs?: number;
  /** Additional environment variables (AGENT_FAB_RUN_ID, AGENT_FAB_BASE_BRANCH, …) */
  env?: Record<string, string>;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
  /** A host the sandbox refused during this stage (host and port) */
  onRefusedHost?: (host: string, port: number) => void;
}

export interface CommandResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

/**
 * A coding agent that runs the agent and prompt nodes (pi, …). The engine only sees it through
 * Executors; the board uses checkModel before runs start.
 */
export interface AgentBackend {
  /** Name of the backend, e.g. "pi" */
  readonly id: string;
  /** Workflow attributes of this backend (e.g. pi.extensions), for validation */
  readonly attrs?: readonly string[];
  openSession(options: LlmSessionOptions): Promise<LlmSession>;
  /** Check that a model answers (throws ModelError with the provider's error) */
  checkModel?(ref: ModelRef, cwd: string): Promise<void>;
  /**
   * Network rules this backend's agent needs in a sandbox, from the person's settings only.
   * `models`: the models the run's nodes of this backend name (empty when none).
   */
  sandboxNetwork?(models?: readonly ModelRef[]): SandboxNetworkRules;
  /** Write the person's settings into a folder of the host that becomes the run's home in its box */
  prepareSandbox?(home: string, log?: (message: string) => void): void | Promise<void>;
}

export interface Executors {
  openSession(options: LlmSessionOptions): Promise<LlmSession>;
  /** Agent backend used when a node names none (e.g. "pi") */
  readonly defaultAgent?: string;
  runCommand(options: CommandOptions): Promise<CommandResult>;
  /** Commit all changes in the worktree; true if something was committed */
  checkpoint?(cwd: string, message: string): Promise<boolean>;
  /** Set an annotated tag on HEAD; returns the commit (SHA) */
  tag?(cwd: string, name: string, message: string): Promise<string>;
  /** Current commit (SHA) in the worktree */
  head?(cwd: string): Promise<string>;
}
