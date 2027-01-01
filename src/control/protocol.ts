// Control protocol: a running agent-fab serves its RunManager on a Unix socket, so other programs
// (the pi extension in extension/) can read the board and act on it.
//
// Framing: one JSON object per line, both directions.
//   request   {"id": 1, "method": "list", "params": {...}}
//   response  {"id": 1, "result": ...}  or  {"id": 1, "error": {"message": "..."}}
//   event     {"event": "runs", "runs": [...]}   (after "subscribe", on every change)
//
// The daemon (agent-fab serve) also serves the board itself to its TUI (RemoteBoard): the full run
// states after "subscribe_board" ("board" events), a run's live log after "watch_log" ("log"
// events), and the Board methods in BOARD_CALLS through "call".
//
// Sockets live in one directory for all boards (default ~/.agent-fab/boards, AGENT_FAB_SOCKET_DIR),
// one per repo, so a client finds every running board by listing it. Directory 0700, socket 0600.

import type { AutoPass } from "../board/auto.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DONE_STATUSES, runForTicket, type Ticket } from "../board/backlog.ts";
import { columnFor, type Column } from "../board/columns.ts";
import { mergeStateBlocker, prUrlOf, sandboxOf } from "../engine/state.ts";
import type { LogEntry, PendingQuestion, RunState, StageRecord } from "../engine/types.ts";
import type { ModelCheckState, UnreadableRunFile } from "../board/manager.ts";
import { fabEnv } from "../env.ts";

export const PROTOCOL_VERSION = 2;

/** Longest stage output sent along with a question; the board keeps the full text */
const MAX_DETAILS = 4000;

export function socketDir(): string {
  return fabEnv("SOCKET_DIR") || join(homedir(), ".agent-fab", "boards");
}

/** Socket of the board for a repo: readable name plus a hash of the full path */
export function socketPath(repo: string, dir = socketDir()): string {
  const name = basename(repo).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 24) || "repo";
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 10);
  return join(dir, `${name}-${hash}.sock`);
}

export interface BoardInfo {
  protocol: number;
  repo: string;
  repoName: string;
  pid: number;
  startedAt: number;
  demo: boolean;
  /** agent-fab version number of the serving process (since protocol 2) */
  version?: string;
  /** Commit the serving process was built from, with "+" when tracked files had changes; absent for a release or without git */
  commit?: string;
  /** The serving process runs from the sources (a checkout), not from a built package */
  sources?: boolean;
  /** Served by a daemon (agent-fab serve) that a TUI connects to, not by a TUI (since protocol 2) */
  daemon?: boolean;
  /** Agent of nodes without an agent attribute (since 0.9.0; not for the demo) */
  agent?: string;
  /** Sandbox provider new runs use, e.g. "none" */
  sandbox?: string;
  /** Hosts from .board/config.json sandboxHosts every process of a run may reach */
  sandboxHosts?: string[];
}

/**
 * Names that tell the boards apart, by repo path: the repo name, and for repos with the same name as
 * many parent directories as it takes (work/app, private/app). Demo boards are "demo", "demo 2", …
 * in the order they started. A board's name can change when another board with its name starts.
 */
export function boardLabels(boards: readonly BoardInfo[]): Map<string, string> {
  const labels = new Map<string, string>();
  const demos = boards.filter((b) => b.demo).sort((a, b) => a.startedAt - b.startedAt || a.repo.localeCompare(b.repo));
  demos.forEach((b, i) => labels.set(b.repo, i === 0 ? "demo" : `demo ${i + 1}`));
  const taken = new Set(labels.values());

  const real = boards.filter((b) => !b.demo);
  const segments = new Map(real.map((b) => [b.repo, b.repo.split("/").filter(Boolean)]));
  const depth = new Map(real.map((b) => [b.repo, 1]));
  const label = (b: BoardInfo) => segments.get(b.repo)!.slice(-depth.get(b.repo)!).join("/") || b.repo;
  for (;;) {
    const count = new Map<string, number>();
    for (const b of real) count.set(label(b), (count.get(label(b)) ?? 0) + 1);
    const clashing = real.filter((b) => count.get(label(b))! > 1 || taken.has(label(b)));
    let grew = false;
    for (const b of clashing) {
      if (depth.get(b.repo)! < segments.get(b.repo)!.length) {
        depth.set(b.repo, depth.get(b.repo)! + 1);
        grew = true;
      }
    }
    if (!grew) break;
  }
  for (const b of real) labels.set(b.repo, label(b));
  return labels;
}

/** Does query name this board? Its name (see boardLabels), repo name, full path or the end of the path */
export function matchesBoard(info: BoardInfo, label: string, query: string): boolean {
  const q = query.trim().replace(/\/+$/, "").toLowerCase();
  if (!q) return false;
  const repo = info.repo.toLowerCase();
  return label.toLowerCase() === q || info.repoName.toLowerCase() === q || repo === q || repo.endsWith(`/${q}`);
}

export interface QuestionSummary {
  id: string;
  kind: PendingQuestion["kind"];
  method?: PendingQuestion["method"];
  title: string;
  message?: string;
  /** Output of the previous stage, cut to MAX_DETAILS characters */
  details?: string;
  options: { key?: string; text: string }[];
  /** A free-text answer is accepted (instead of or in addition to the options) */
  freeform: boolean;
  createdAt: number;
}

export interface RunSummary {
  id: string;
  title: string;
  repoName: string;
  workflow: string;
  status: RunState["status"];
  column: Column;
  node?: string;
  question?: QuestionSummary;
  error?: string;
  cost: number;
  tokens: number;
  diff?: { files: number; added: number; removed: number };
  prUrl?: string;
  /**
   * How the run branch stands against its base, once the board checked it (finished runs): commits
   * of the base it lacks and files that would conflict; behind 0 means up to date
   */
  base?: { branch: string; behind: number; conflicts: string[] };
  /** Why m cannot merge the run, for finished runs (older daemons leave it out) */
  mergeBlocker?: string;
  /** The run's worktree is no longer on disk (removed by hand, or by git worktree prune) */
  worktreeGone?: boolean;
  /** Only for a run whose files are in a box, not on the host: is the box still there? */
  box?: "there" | "gone";
  /** The run's branch and worktree, and the branch it merges into (older daemons leave them out) */
  branch?: string;
  baseBranch?: string;
  worktree?: string;
  /** Sandbox provider the run uses; run files without the field count as "none" */
  sandbox?: string;
  /** Model of the latest agent stage as provider/model, when one was reported or named */
  model?: string;
  /** The last published version (runs with versions merge it, not the whole branch), e.g. "v2 (run/a3d7d8/v2)" */
  version?: string;
  createdAt: number;
  updatedAt: number;
}

/** Longest agent response and command output a RunDetails carries (their ends) */
const MAX_LOG_TEXT = 8000;

const tail = (text: string) => (text.length > MAX_LOG_TEXT ? `… (cut, ${text.length} characters in all)\n${text.slice(-MAX_LOG_TEXT)}` : text);

/** A run in full for board_log: its stages, the last agent response and the last command output (ends) */
export interface RunDetails {
  run: RunSummary;
  goal: string;
  workflowPath: string;
  history: StageRecord[];
  lastResponse?: { nodeId: string; text: string };
  commandOutput?: string;
  /** Net runtime so far, without pauses */
  activeMs: number;
  budgetMs?: number;
  resumes?: number;
  versions?: { n: number; tag: string }[];
  finishedAt?: number;
}

export function runDetails(s: RunState, filesThere?: boolean, now = Date.now()): RunDetails {
  const details: RunDetails = {
    run: summarizeRun(s, filesThere),
    goal: s.goal,
    workflowPath: s.workflowPath,
    history: s.history,
    // as elapsedOf in the runner, which this module does not load
    activeMs: (s.activeMs ?? 0) + (s.activeSince !== undefined && s.finishedAt === undefined ? Math.max(0, now - s.activeSince) : 0),
  };
  const llm = s.history.findLast((st) => (st.type === "agent" || st.type === "prompt") && typeof s.context[`response.${st.nodeId}`] === "string");
  if (llm) details.lastResponse = { nodeId: llm.nodeId, text: tail(s.context[`response.${llm.nodeId}`] as string) };
  const out = s.context["command.output"];
  if (typeof out === "string" && out !== "") details.commandOutput = tail(out);
  if (s.budgetMs !== undefined) details.budgetMs = s.budgetMs;
  if (s.resumes) details.resumes = s.resumes;
  if (s.versions?.length) details.versions = s.versions.map((v) => ({ n: v.n, tag: v.tag }));
  if (s.finishedAt !== undefined) details.finishedAt = s.finishedAt;
  return details;
}

/** filesThere: whether the run's worktree or box is still there (left out: not checked, e.g. the demo) */
export function summarizeRun(s: RunState, filesThere?: boolean): RunSummary {
  const summary: RunSummary = {
    id: s.id,
    title: s.title,
    repoName: s.repoName,
    workflow: s.workflowName,
    status: s.status,
    column: columnFor(s),
    cost: s.stats.cost,
    tokens: s.stats.tokens,
    branch: s.branch,
    baseBranch: s.baseBranch,
    ...(s.box ? { box: filesThere === false ? "gone" as const : "there" as const } : { worktree: s.worktree }),
    sandbox: sandboxOf(s),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
  const last = s.versions?.at(-1);
  if (last) summary.version = `v${last.n} (${last.tag})`;
  if (s.currentNode) summary.node = s.currentNode;
  if (s.model) summary.model = s.model;
  if (s.error) summary.error = s.error;
  if (s.diff) summary.diff = { ...s.diff };
  const pr = prUrlOf(s);
  if (pr) summary.prUrl = pr;
  if (s.baseStatus) summary.base = { branch: s.baseBranch, behind: s.baseStatus.behind, conflicts: [...s.baseStatus.conflicts] };
  if (summary.column === "merge") {
    const blocker = mergeStateBlocker(s);
    if (blocker) summary.mergeBlocker = blocker;
  }
  if (filesThere === false && !s.box) summary.worktreeGone = true;
  const q = s.pending;
  if (q) {
    summary.question = {
      id: q.id,
      kind: q.kind,
      title: q.title,
      options: q.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text })),
      freeform: q.freeform,
      createdAt: q.createdAt,
    };
    if (q.method) summary.question.method = q.method;
    if (q.message) summary.question.message = q.message;
    if (q.details) summary.question.details = q.details.length > MAX_DETAILS ? `${q.details.slice(0, MAX_DETAILS)}\n… (cut)` : q.details;
  }
  return summary;
}

export interface TicketSummary {
  /** "<feature>/<NN>" */
  id: string;
  feature: string;
  number: string;
  title: string;
  status: string;
  state: Ticket["state"];
  /** Open blockers (numbers) */
  blockedBy: string[];
  criteria: { done: number; total: number };
  /** The workflow its Workflow: line names; without, implement-ticket */
  workflow?: string;
  path: string;
  uncommitted: boolean;
  warnings: string[];
  /** Run working on it, if any */
  run?: { id: string; status: RunState["status"] };
  /** Why it cannot be started now; undefined: it can */
  startBlocker?: string;
  /** Full text, only when asked for one ticket */
  text?: string;
}

export function summarizeTicket(t: Ticket, runs: readonly RunState[], startBlocker: string | undefined, withText = false): TicketSummary {
  const run = runForTicket(t, runs);
  return {
    id: t.id,
    feature: t.feature,
    number: t.number,
    title: t.title,
    status: t.status,
    state: t.state,
    blockedBy: t.openBlockers,
    criteria: { ...t.criteria },
    ...(t.workflow ? { workflow: t.workflow } : {}),
    path: t.path,
    uncommitted: t.uncommitted,
    warnings: [...t.warnings],
    ...(run ? { run: { id: run.id, status: run.status } } : {}),
    ...(startBlocker ? { startBlocker } : {}),
    ...(withText ? { text: t.text } : {}),
  };
}

export { DONE_STATUSES };

export interface StartTicketParams {
  /** Ticket id "<feature>/<NN>", or its path relative to the repo */
  ticket: string;
}

/** A new backlog ticket, as n on the board writes it */
export interface CreateTicketParams {
  title: string;
  /** Feature folder under .scratch; default: the most recently changed one, else "backlog" */
  feature?: string;
  /** "What to build"; the title when missing */
  what?: string;
  /** Acceptance criteria, one per entry */
  criteria?: string[];
  /** Numbers of the tickets of the same feature it depends on */
  blockedBy?: string[];
  /** Ticket workflow it runs, e.g. "quick-ticket"; without, implement-ticket */
  workflow?: string;
}

export interface CreateTicketResult {
  ticket: TicketSummary;
  /** Committed in the main checkout; otherwise why not */
  committed: boolean;
  notCommittedReason?: string;
}

export interface AnswerParams {
  run: string;
  /** Option: shortcut key ("A"), text ("Accept") or full label ("[A] Accept"), case-insensitive */
  choice?: string;
  /** Free text, or a note along with the choice */
  text?: string;
  /** Only answer if this is still the open question (guards against answering a newer one) */
  question?: string;
}

export type Request =
  | { id: number; method: "hello"; params?: undefined }
  | { id: number; method: "list"; params?: undefined }
  | { id: number; method: "subscribe"; params?: undefined }
  | { id: number; method: "answer"; params: AnswerParams }
  | { id: number; method: "backlog"; params?: { ticket?: string } }
  | { id: number; method: "start_ticket"; params: StartTicketParams }
  | { id: number; method: "create_ticket"; params: CreateTicketParams };

/** Board methods a TUI may call on the daemon ("call", params {name, args}) */
export const BOARD_CALLS = [
  "checkAllModels",
  "createRun",
  "answer",
  "steer",
  "canSteer",
  "cancel",
  "requestStop",
  "setBudget",
  "resumable",
  "resumeBlocker",
  "resume",
  "returnBlocker",
  "returnRun",
  "return",
  "updateBlocker",
  "update",
  "deliverBlocker",
  "deliver",
  "mergeBlocker",
  "needsUpdate",
  "merge",
  "discard",
  "diff",
  "files",
] as const;
export type BoardCall = (typeof BOARD_CALLS)[number];

/**
 * The board for a TUI: run states that changed since the last event (all of them in the first
 * one after subscribe_board), the ids of all runs in order (runs not listed are gone), the model
 * check and the runs whose agent can be steered right now.
 */
export interface BoardEvent {
  event: "board";
  ids: string[];
  changed: RunState[];
  models: ModelCheckState;
  steerable: string[];
  /** Run files under .board/runs that could not be read when the daemon loaded them */
  unreadable?: UnreadableRunFile[];
  /** The autopilot's passes worth showing (since 0.10.0; only from a daemon) */
  auto?: AutoPass[];
}

/**
 * New log of a watched run: entries from index start on (counted since the run's first entry,
 * dropped ones included) replace what the client has from there; the last one may have grown.
 */
export interface LogEvent {
  event: "log";
  run: string;
  start: number;
  entries: LogEntry[];
}

export type Response = { id: number; result: unknown } | { id: number; error: { message: string } };

/** What a shell in a run's box wrote (base64), or how it ended */
export type ShellOutput =
  | { stream: "stdout" | "stderr"; data: string }
  | { stream: "exit"; code: number | null; signal: NodeJS.Signals | null; error?: string };
export type ShellEvent = { event: "shell"; session: string } & ShellOutput;

export interface RunsEvent {
  event: "runs";
  runs: RunSummary[];
}

/** Splits a byte stream into JSON lines; calls onMessage per complete line */
export function lineReader(onMessage: (msg: unknown) => void, onError: (err: Error) => void): (chunk: Buffer | string) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) {
        onError(err as Error);
      }
    }
  };
}
