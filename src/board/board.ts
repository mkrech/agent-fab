// Board: what the TUI needs from the runs of a repo. RunManager serves it in the same process
// (demo, tests); RemoteBoard (src/control/remote-board.ts) serves it from the repo's daemon over
// its control socket. Methods that look at files or git may answer later (a Promise) when the
// runs live in another process.

import type { LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import type { AutoAction, AutoPass, AutoPreview, AutoStartOptions } from "./auto.ts";
import type { ModelCheckState, UnreadableRunFile, WorkflowInfo } from "./manager.ts";

export type MaybePromise<T> = T | Promise<T>;

export interface BoardRun {
  state: RunState;
  /** The live log; with a RemoteBoard only filled while watch(id) is active */
  log: LogEntry[];
}

/** Log entries of a run that the daemon keeps, and a board shows */
export const MAX_LOG = 3000;

/** A command's log entry is split into a new entry once it reaches this many characters */
export const MAX_LOG_COMMAND_ENTRY = 16 * 1024;

/** Characters of text a run's log keeps in all; the oldest entries go first */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;

/**
 * Split a command's log entry into entries of at most `limit` characters, at a line break where
 * there is one. The line break stays at the start of the next entry, so joining the entries gives
 * the original text again; the board draws them one below the other and drops that leading break.
 */
export function splitCommandEntry(text: string, limit = MAX_LOG_COMMAND_ENTRY): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (text.length - start > limit) {
    let cut = text.lastIndexOf("\n", start + limit);
    if (cut <= start) cut = start + limit;
    else while (cut > start + 1 && text[cut - 1] === "\n") cut--;
    chunks.push(text.slice(start, cut));
    start = cut;
  }
  chunks.push(text.slice(start));
  return chunks;
}

/** Drop the oldest entries until the log fits MAX_LOG entries and MAX_LOG_BYTES characters; returns how many went */
export function trimLog(log: LogEntry[]): number {
  let bytes = 0;
  for (const entry of log) bytes += entry.text.length;
  let drop = 0;
  // keep at least the newest entry, even if it alone is over the limit (agent text is not split)
  while (drop < log.length - 1 && (log.length - drop > MAX_LOG || bytes > MAX_LOG_BYTES)) {
    bytes -= log[drop]!.text.length;
    drop++;
  }
  if (drop > 0) log.splice(0, drop);
  return drop;
}

/**
 * Add one entry to a log as the board keeps it: entries marked append join the previous one of
 * the same kind and node, and a command's output continues in bounded chunks. Does not trim.
 */
export function appendLogEntry(log: LogEntry[], entry: LogEntry): void {
  const last = log.at(-1);
  const append = entry.append && last !== undefined && last.kind === entry.kind && last.nodeId === entry.nodeId;
  if (entry.kind === "command") {
    // a command's output goes on in new entries: its entry stays bounded, and the watchers
    // are not sent an ever growing last entry again
    const chunks = splitCommandEntry(append ? last!.text + entry.text : entry.text);
    if (append) last!.text = chunks[0]!;
    else log.push({ ...entry, text: chunks[0]!, append: false });
    for (let i = 1; i < chunks.length; i++) log.push({ ...entry, text: chunks[i]!, append: false });
  } else if (append) {
    last!.text += entry.text;
  } else {
    log.push({ ...entry, append: false });
  }
}

/** Join the raw entries of a saved log and bound it like a live log: join first, then limit */
export function joinLogEntries(raw: readonly LogEntry[]): LogEntry[] {
  const log: LogEntry[] = [];
  for (const entry of raw) appendLogEntry(log, entry);
  trimLog(log);
  return log;
}

/** The ticket autopilot of a daemon's board (see auto.ts) */
export interface Autopilot {
  /** The passes worth showing (open ones, else the last), as the daemon last sent them */
  passes(): AutoPass[];
  /** `options.tickets`: only these tickets of the feature (see AutoStartOptions) */
  preview(feature: string, options?: AutoStartOptions): Promise<AutoPreview>;
  start(feature: string, options?: AutoStartOptions): Promise<AutoPass>;
  act(action: AutoAction, pass: string): Promise<AutoPass>;
}

export interface Board {
  readonly repo: string;
  /** Sandbox provider new runs of this board use, e.g. "none" or "srt"; a daemon keeps the one it started with */
  readonly sandbox?: string;
  /** Hosts from .board/config.json sandboxHosts every process of a run may reach */
  readonly sandboxHosts?: readonly string[];
  /** Only a daemon's board has one: the autopilot lives in the daemon */
  readonly autopilot?: Autopilot;
  /** State of the model check, for the board's header */
  readonly models: ModelCheckState;
  list(): RunState[];
  get(id: string): BoardRun | undefined;
  /** Run files under .board/runs that could not be read when the board loaded them */
  unreadableRuns?(): UnreadableRunFile[];
  /** Called (batched) after every change of the runs */
  subscribe(listener: () => void): () => void;
  /** Keep the log of a run up to date while the watch view shows it; returns the stop */
  watch(id: string): () => void;
  canSteer(id: string): boolean;
  /** What m merges: the last published version, otherwise the run branch */
  mergeTarget(id: string): { ref: string; label: string } | undefined;

  listWorkflows(): WorkflowInfo[];
  checkAllModels(): Promise<ModelCheckState>;
  createRun(workflowPath: string, title: string, inputs: Record<string, string>): Promise<RunState>;

  answer(id: string, answer: QuestionAnswer): MaybePromise<boolean>;
  steer(id: string, text: string, mode?: "steer" | "followUp"): Promise<boolean>;
  cancel(id: string): Promise<void>;
  requestStop(id: string): MaybePromise<boolean>;
  setBudget(id: string, spec: string): MaybePromise<number>;

  resumable(): MaybePromise<RunState[]>;
  resumeBlocker(id: string): MaybePromise<string | undefined>;
  resume(id: string): MaybePromise<void>;
  returnBlocker(id: string): MaybePromise<string | undefined>;
  returnRun(id: string, notes: string): Promise<void>;
  updateBlocker(id: string): MaybePromise<string | undefined>;
  update(id: string): Promise<void>;
  deliverBlocker(id: string): MaybePromise<string | undefined>;
  deliver(id: string): MaybePromise<void>;
  mergeBlocker(id: string): MaybePromise<string | undefined>;
  needsUpdate(id: string): Promise<{ behind: number; conflicts: string[] } | undefined>;
  /** Merge the run; returns a notice for the board when hooks were left out, if any */
  merge(id: string): Promise<string | undefined>;
  discard(id: string, as?: "discarded" | "delivered"): Promise<void>;
  diff(id: string): Promise<string>;
}
