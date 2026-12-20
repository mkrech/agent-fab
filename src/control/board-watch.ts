// Watches every running agent-fab board on this machine (through the control sockets in the socket
// directory). For agent-fab watch, which the plugins read.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BoardClient } from "./client.ts";
import { type BoardInfo, type RunSummary, boardLabels, socketDir } from "./protocol.ts";

export const SCAN_INTERVAL_MS = 3000;

/** A watched board with its runs */
export interface WatchedBoard {
  /** Unique among the watched boards (see boardLabels) */
  name: string;
  info: BoardInfo;
  runs: RunSummary[];
}

export interface WatchOptions {
  /** Directory of the sockets */
  dir?: string;
  /** Watch only the board on this socket */
  path?: string;
}

export interface BoardWatch {
  /** Resolves after the first scan: the boards that ran then are known, with their runs */
  ready: Promise<void>;
  boards(): WatchedBoard[];
  stop(): void;
}

interface Watched {
  client: BoardClient;
  info: BoardInfo;
  runs: RunSummary[];
  /** The board sent its runs; until then they are unknown, not none */
  known: boolean;
}

/** Scan for boards now and every SCAN_INTERVAL_MS, subscribe to each; onChange when they or their runs changed */
export function watchBoards(onChange: () => void, options: WatchOptions = {}): BoardWatch {
  const { dir = socketDir() } = options;
  const watched = new Map<string, Watched>();
  const connecting = new Set<string>();
  let stopped = false;

  /** Names of the watched boards, unique among them (see boardLabels) */
  const labelOf = (w: Watched): string => boardLabels([...watched.values()].map((x) => x.info)).get(w.info.repo) ?? w.info.repoName;

  const onRuns = (w: Watched, runs: RunSummary[]) => {
    w.runs = runs;
    w.known = true;
    onChange();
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
        if (!stopped) onChange();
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
  const timer = setInterval(() => void scan(), SCAN_INTERVAL_MS);
  timer.unref();

  return {
    ready,
    boards: () => [...watched.values()].filter((w) => w.known).map((w) => ({ name: labelOf(w), info: w.info, runs: w.runs })),
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const w of watched.values()) w.client.close();
      watched.clear();
    },
  };
}
