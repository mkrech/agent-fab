// Watches every running agent-fab board on this machine (through the control sockets in the socket
// directory) for a coding agent's UI: what its status line shows, and the questions that are new
// since the last update. Shared by the pi extension, the opencode plugin and agent-fab watch.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BoardClient } from "./client.ts";
import { type BoardInfo, type RunSummary, boardLabels, socketDir } from "./protocol.ts";

export const SCAN_INTERVAL_MS = 3000;

/** What a status line shows; undefined while no board runs */
export interface BoardSummary {
  /** The board's name when one runs, else "<n> boards" */
  where: string;
  running: number;
  waiting: number;
}

/** A run whose question waits for an answer, with the name of its board */
export interface WaitingRun {
  board: string;
  run: RunSummary & { question: NonNullable<RunSummary["question"]> };
}

export interface BoardWatchHandlers {
  /** The boards or their runs changed */
  onChange(summary: BoardSummary | undefined): void;
  /** Questions that are new since the last update of one board */
  onQuestions(board: string, runs: WaitingRun["run"][]): void;
}

/** A watched board with its runs */
export interface WatchedBoard {
  /** Unique among the watched boards (see boardLabels) */
  name: string;
  info: BoardInfo;
  runs: RunSummary[];
}

export interface WatchOptions {
  intervalMs?: number;
  /** Directory of the sockets */
  dir?: string;
  /** Watch only the board on this socket */
  path?: string;
}

export interface BoardWatch {
  /** Resolves after the first scan: the boards that ran then are known, with their runs */
  ready: Promise<void>;
  boards(): WatchedBoard[];
  summary(): BoardSummary | undefined;
  /** The runs waiting for an answer on all watched boards */
  waiting(): WaitingRun[];
  stop(): void;
}

/** "agent-fab app #a3d7d8 waits: Accept plan? (Add login)" or a list for several */
export function questionNotice(board: string, runs: WaitingRun["run"][]): string {
  if (runs.length === 1) {
    const r = runs[0]!;
    return `agent-fab ${board} #${r.id} waits: ${r.question.title} (${r.title})`;
  }
  return `agent-fab ${board}: ${runs.length} questions wait: ${runs.map((r) => `#${r.id} ${r.question.title} (${r.title})`).join("; ")}`;
}

interface Watched {
  client: BoardClient;
  info: BoardInfo;
  runs: RunSummary[];
  /** The board sent its runs; until then they are unknown, not none */
  known: boolean;
}

const asked = (r: RunSummary): r is WaitingRun["run"] => r.question !== undefined;

/** Scan for boards now and every intervalMs, subscribe to each, report changes and new questions */
export function watchBoards(handlers: BoardWatchHandlers, options: WatchOptions = {}): BoardWatch {
  const { intervalMs = SCAN_INTERVAL_MS, dir = socketDir() } = options;
  const watched = new Map<string, Watched>();
  const connecting = new Set<string>();
  /** Questions already announced (by question id) */
  const announced = new Set<string>();
  let stopped = false;

  /** Names of the watched boards, unique among them (see boardLabels) */
  const labelOf = (w: Watched): string => boardLabels([...watched.values()].map((x) => x.info)).get(w.info.repo) ?? w.info.repoName;

  const summary = (): BoardSummary | undefined => {
    if (watched.size === 0) return undefined;
    const all = [...watched.values()].flatMap((w) => w.runs);
    return {
      where: watched.size === 1 ? labelOf([...watched.values()][0]!) : `${watched.size} boards`,
      running: all.filter((r) => r.status === "running").length,
      waiting: all.filter((r) => r.status === "waiting").length,
    };
  };

  const onRuns = (w: Watched, runs: RunSummary[]) => {
    w.runs = runs;
    w.known = true;
    const fresh = runs.filter(asked).filter((r) => !announced.has(r.question.id));
    for (const r of fresh) announced.add(r.question.id);
    if (fresh.length > 0) handlers.onQuestions(labelOf(w), fresh);
    handlers.onChange(summary());
  };

  const connect = async (path: string) => {
    if (watched.has(path) || connecting.has(path)) return;
    connecting.add(path);
    try {
      const client = await BoardClient.connect(path);
      if (stopped) return client.close();
      const info = await client.hello();
      const w: Watched = { client, info, runs: [], known: false };
      const first = Promise.withResolvers<void>();
      watched.set(path, w);
      client.onClose(() => {
        watched.delete(path);
        first.resolve();
        if (!stopped) handlers.onChange(summary());
      });
      await client.subscribe((e) => {
        onRuns(w, e.runs);
        first.resolve();
      });
      await first.promise;
    } catch {
      // not a live board (findBoards cleans up stale sockets)
    } finally {
      connecting.delete(path);
    }
  };

  const scan = async (): Promise<void> => {
    if (options.path !== undefined) return connect(options.path);
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".sock"));
    } catch {
      return;
    }
    await Promise.all(files.map((f) => connect(join(dir, f))));
  };

  const ready = scan();
  const timer = setInterval(() => void scan(), intervalMs);
  timer.unref();

  return {
    ready,
    boards: () => [...watched.values()].filter((w) => w.known).map((w) => ({ name: labelOf(w), info: w.info, runs: w.runs })),
    summary,
    waiting: () => [...watched.values()].flatMap((w) => w.runs.filter(asked).map((run) => ({ board: labelOf(w), run }))),
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const w of watched.values()) w.client.close();
      watched.clear();
    },
  };
}
