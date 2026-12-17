// Board: what the TUI needs from the runs of a repo. RunManager serves it in the same process
// (demo, --no-daemon, tests); RemoteBoard (src/control/remote-board.ts) serves it from the
// repo's daemon over its control socket. Methods that look at files or git may answer later
// (a Promise) when the runs live in another process.

import type { LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import type { AutoAction, AutoPass, AutoPreview, AutoStartOptions } from "./auto.ts";
import type { ModelCheckState, WorkflowInfo } from "./manager.ts";

export type MaybePromise<T> = T | Promise<T>;

export interface BoardRun {
  state: RunState;
  /** The live log; with a RemoteBoard only filled while watch(id) is active */
  log: LogEntry[];
}

/** Log entries of a run that the daemon keeps, and a board shows */
export const MAX_LOG = 3000;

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
  /** Only a daemon's board has one: the autopilot lives in the daemon */
  readonly autopilot?: Autopilot;
  /** State of the model check, for the board's header */
  readonly models: ModelCheckState;
  list(): RunState[];
  get(id: string): BoardRun | undefined;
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
  updateBlocker(id: string): MaybePromise<string | undefined>;
  update(id: string): Promise<void>;
  deliverBlocker(id: string): MaybePromise<string | undefined>;
  deliver(id: string): MaybePromise<void>;
  mergeBlocker(id: string): MaybePromise<string | undefined>;
  needsUpdate(id: string): Promise<{ behind: number; conflicts: string[] } | undefined>;
  merge(id: string): Promise<void>;
  discard(id: string, as?: "discarded" | "delivered"): Promise<void>;
  diff(id: string): Promise<string>;
}
