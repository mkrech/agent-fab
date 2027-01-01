// RemoteBoard: the Board of a repo whose runs live in its daemon (agent-fab serve). It mirrors the
// run states from "board" events, so the TUI reads them synchronously as from a RunManager, keeps
// the log of the run the watch view shows ("log" events), and sends every action as a "call".
// Workflows are files: it lists them itself.

import type { AutoPass } from "../board/auto.ts";
import { join } from "node:path";
import { type Autopilot, type Board, type BoardRun, trimLog } from "../board/board.ts";
import { BOARD_DIR, type ModelCheckState, type UnreadableRunFile, type WorkflowInfo, listWorkflowsOf, mergeTargetOf } from "../board/manager.ts";
import type { LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import { type VersionInfo, formatVersion, versionsCompatible } from "../version.ts";
import { BoardClient, type ShellIo } from "./client.ts";
import type { BoardCall, BoardEvent, BoardInfo, LogEvent } from "./protocol.ts";

/** Actions like merge or a model check may take minutes; a dead daemon closes the socket anyway */
const CALL_TIMEOUT_MS = 30 * 60_000;

export class DaemonVersionError extends Error {}

export class RemoteBoard implements Board {
  readonly repo: string;
  readonly info: BoardInfo;
  private readonly client: BoardClient;
  private readonly runs = new Map<string, RunState>();
  private order: string[] = [];
  private modelState: ModelCheckState = { state: "unchecked" };
  private steerable = new Set<string>();
  private unreadable: UnreadableRunFile[] = [];
  private passes: AutoPass[] = [];
  /** The daemon's autopilot, through the socket (a daemon before 0.10.0 sends no passes) */
  readonly autopilot?: Autopilot;
  private readonly logs = new Map<string, { base: number; entries: LogEntry[]; watchers: number }>();
  private readonly listeners = new Set<() => void>();

  private constructor(repo: string, client: BoardClient, info: BoardInfo, autopilot: boolean) {
    this.repo = repo;
    this.client = client;
    this.info = info;
    if (autopilot) {
      this.autopilot = {
        passes: () => this.passes,
        preview: (feature, options) => client.autoPreview(feature, options),
        start: (feature, options) => client.autoStart(feature, options),
        act: (action, pass) => client.autoAction(action, pass),
      };
    }
  }

  /**
   * Connect to the daemon on a socket and wait for the first board. With version, refuses a
   * daemon of another agent-fab version, or of another commit of the same version when both are
   * built packages with a commit (it would serve other code than this TUI expects).
   * autopilot: false for a server that has none (the demo).
   */
  static async connect(
    path: string,
    options: { version?: string | VersionInfo; commit?: string; sources?: boolean; timeoutMs?: number; autopilot?: boolean } = {},
  ): Promise<RemoteBoard> {
    const client = await BoardClient.connect(path, options.timeoutMs);
    try {
      const info = await client.hello();
      const local: VersionInfo | undefined = options.version
        ? typeof options.version === "string"
          ? { version: options.version, ...(options.commit ? { commit: options.commit } : {}), ...(options.sources ? { sources: true } : {}) }
          : options.version
        : undefined;
      if (local && !versionsCompatible(local, info)) {
        throw new DaemonVersionError(
          `The daemon for ${info.repo} runs agent-fab ${formatVersion(info.version, info.commit)}, this is ${formatVersion(local.version, local.commit)}. ` +
            "Stop it with agent-fab stop (running runs are interrupted and can be resumed), then start agent-fab again.",
        );
      }
      const board = new RemoteBoard(info.repo, client, info, options.autopilot ?? true);
      const first = new Promise<void>((resolve) => {
        client.onEvent((e) => {
          if (e.event === "board") {
            board.applyBoard(e as unknown as BoardEvent);
            resolve();
          } else if (e.event === "log") board.applyLog(e as unknown as LogEvent);
        });
      });
      await client.request("subscribe_board");
      await first;
      return board;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  private applyBoard(e: BoardEvent): void {
    for (const s of e.changed) this.runs.set(s.id, s);
    const ids = new Set(e.ids);
    for (const id of [...this.runs.keys()]) if (!ids.has(id)) this.runs.delete(id);
    this.order = e.ids;
    this.modelState = e.models;
    this.steerable = new Set(e.steerable);
    if (e.unreadable) this.unreadable = e.unreadable;
    this.passes = e.auto ?? [];
    this.notify();
  }

  private applyLog(e: LogEvent): void {
    const log = this.logs.get(e.run);
    if (!log) return;
    // the event starts before what is kept or past its end (a first watch after the daemon
    // dropped entries starts at logDropped): keep nothing and start at its index
    if (e.start < log.base || e.start > log.base + log.entries.length) {
      log.base = e.start;
      log.entries = [];
    }
    log.entries.splice(e.start - log.base, Infinity, ...e.entries);
    log.base += trimLog(log.entries);
    this.notify();
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  /** Called when the daemon goes away (stopped, crashed) */
  onClose(listener: () => void): void {
    this.client.onClose(listener);
  }

  get closed(): boolean {
    return this.client.isClosed;
  }

  /** Disconnect; the daemon and its runs keep going */
  close(): void {
    this.client.close();
  }

  /** Stop the daemon: it interrupts and saves its active runs, as quitting the board did before */
  async shutdown(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.client.onClose(resolve));
    await this.client.request("shutdown");
    await closed;
  }

  private call<T>(name: BoardCall, ...args: unknown[]): Promise<T> {
    return this.client.request<T>("call", { name, args }, CALL_TIMEOUT_MS);
  }

  // ---------------------------------------------------------------- Board

  get models(): ModelCheckState {
    return this.modelState;
  }

  get sandbox(): string {
    return this.info.sandbox ?? "none";
  }

  get sandboxHosts(): readonly string[] {
    return this.info.sandboxHosts ?? [];
  }

  list(): RunState[] {
    return this.order.flatMap((id) => this.runs.get(id) ?? []);
  }

  get(id: string): BoardRun | undefined {
    const state = this.runs.get(id);
    return state ? { state, log: this.logs.get(id)?.entries ?? [] } : undefined;
  }

  unreadableRuns(): UnreadableRunFile[] {
    return this.unreadable;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  watch(id: string): () => void {
    const log = this.logs.get(id);
    if (log) log.watchers++;
    else {
      this.logs.set(id, { base: 0, entries: [], watchers: 1 });
      void this.client.request("watch_log", { run: id }).catch(() => {});
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      const current = this.logs.get(id);
      if (!current || --current.watchers > 0) return;
      this.logs.delete(id);
      void this.client.request("unwatch_log", { run: id }).catch(() => {});
    };
  }

  canSteer(id: string): boolean {
    return this.steerable.has(id);
  }

  mergeTarget(id: string): { ref: string; label: string } | undefined {
    const s = this.runs.get(id);
    return s ? mergeTargetOf(s) : undefined;
  }

  listWorkflows(): WorkflowInfo[] {
    return listWorkflowsOf(join(this.repo, BOARD_DIR));
  }

  checkAllModels(): Promise<ModelCheckState> {
    return this.call("checkAllModels");
  }

  createRun(workflowPath: string, title: string, inputs: Record<string, string>): Promise<RunState> {
    return this.call("createRun", workflowPath, title, inputs);
  }

  answer(id: string, answer: QuestionAnswer): Promise<boolean> {
    return this.call("answer", id, answer);
  }

  steer(id: string, text: string, mode: "steer" | "followUp" = "steer"): Promise<boolean> {
    return this.call("steer", id, text, mode);
  }

  cancel(id: string): Promise<void> {
    return this.call("cancel", id);
  }

  requestStop(id: string): Promise<boolean> {
    return this.call("requestStop", id);
  }

  setBudget(id: string, spec: string): Promise<number> {
    return this.call("setBudget", id, spec);
  }

  resumable(): Promise<RunState[]> {
    return this.call("resumable");
  }

  async resumeBlocker(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("resumeBlocker", id)) ?? undefined;
  }

  async resume(id: string): Promise<void> {
    await this.call("resume", id);
  }

  async returnBlocker(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("returnBlocker", id)) ?? undefined;
  }

  async returnRun(id: string, notes: string): Promise<void> {
    await this.call("returnRun", id, notes);
  }

  async updateBlocker(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("updateBlocker", id)) ?? undefined;
  }

  async update(id: string): Promise<void> {
    await this.call("update", id);
  }

  async deliverBlocker(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("deliverBlocker", id)) ?? undefined;
  }

  async deliver(id: string): Promise<void> {
    await this.call("deliver", id);
  }

  async mergeBlocker(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("mergeBlocker", id)) ?? undefined;
  }

  async needsUpdate(id: string): Promise<{ behind: number; conflicts: string[] } | undefined> {
    return (await this.call<{ behind: number; conflicts: string[] } | null>("needsUpdate", id)) ?? undefined;
  }

  async merge(id: string): Promise<string | undefined> {
    return (await this.call<string | null>("merge", id)) ?? undefined;
  }

  async discard(id: string, as: "discarded" | "delivered" = "discarded"): Promise<void> {
    await this.call("discard", id, as);
  }

  diff(id: string): Promise<string> {
    return this.call("diff", id);
  }

  /** Open a shell in the run's box; resolves when it ended */
  async shell(id: string, io: ShellIo): Promise<void> {
    await this.client.shell(id, io);
  }
}
