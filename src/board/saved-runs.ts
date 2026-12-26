// The runs that left the board: merged, delivered or discarded. Their files stay in .board/runs, so
// the path of a finished ticket can be looked at again. The board reads them itself, as it does the
// tickets: it runs on the daemon's machine, and the daemon keeps only the runs on the board.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { workedMs } from "../engine/runner.ts";
import type { LogEntry, RunState, RunStats } from "../engine/types.ts";
import { sandboxOf } from "../engine/state.ts";
import type { AutoPass } from "./auto.ts";
import { joinLogEntries } from "./board.ts";
import { logFileOf, readLogFile } from "./log-file.ts";
import { BOARD_DIR } from "./manager.ts";

/** How often a directory of runs is read again at most */
const STALE_MS = 2000;

const runsDir = (repo: string) => join(repo, BOARD_DIR, "runs");

/** The ids of the <id>.json files in a directory; none if it is not there */
function savedIds(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

/** The saved file of a run, also of one that left the board; undefined if there is none (or it is broken) */
export function readSavedRun(repo: string, id: string): RunState | undefined {
  try {
    const run = JSON.parse(readFileSync(join(runsDir(repo), `${id}.json`), "utf8")) as RunState;
    if (!Array.isArray(run.history)) return undefined;
    run.sandbox = sandboxOf(run);
    return run;
  } catch {
    return undefined;
  }
}

/** How a run left the board; undefined while it is on it */
export function closedAs(run: RunState | undefined): RunState["closed"] {
  return run?.closed ?? (run?.merged ? "merged" : undefined);
}

/** What the list shows of the run that did a ticket, after it left the board */
export interface PastRun {
  id: string;
  startedAt: number;
  /** Without the time it lay interrupted */
  workedMs: number;
  stats: RunStats;
}

interface ClosedRun {
  /** The ticket it did; none for a discarded one */
  ticket?: string;
  at: number;
  past: PastRun;
}

/** Which run did which ticket, from the files of the runs that were merged or delivered */
export class SavedRuns {
  private readonly repo: string;
  private readonly now: () => number;
  /** The closed runs read so far, which no longer change */
  private readonly closed = new Map<string, ClosedRun>();
  /** The last run that did each ticket, by the ticket's path */
  private last = new Map<string, string>();
  /** The closed passes read so far: the runs a discarded one had merged (none for the others) */
  private readonly passes = new Map<string, string[]>();
  private readAt = Number.NEGATIVE_INFINITY;

  constructor(repo: string, now: () => number = Date.now) {
    this.repo = repo;
    this.now = now;
  }

  /** The run that did a ticket: `run` (the one a pass merged) if it is saved, else the last one */
  forTicket(path: string, run?: string): string | undefined {
    this.refresh();
    if (run !== undefined) return this.closed.has(run) ? run : undefined;
    return this.last.get(path);
  }

  /** The same with when that run started, how long it worked and what it used */
  past(path: string, run?: string): PastRun | undefined {
    const id = this.forTicket(path, run);
    return id === undefined ? undefined : this.closed.get(id)?.past;
  }

  read(id: string): RunState | undefined {
    return readSavedRun(this.repo, id);
  }

  /** The saved log of a run, joined like the live log and bounded after joining; empty if there is none */
  log(id: string): LogEntry[] {
    return joinLogEntries(readLogFile(logFileOf(join(this.repo, BOARD_DIR), id)));
  }

  private refresh(): void {
    if (this.now() - this.readAt < STALE_MS) return;
    this.readAt = this.now();
    const ids = savedIds(runsDir(this.repo));
    const there = new Set(ids);
    for (const id of this.closed.keys()) if (!there.has(id)) this.closed.delete(id);
    for (const id of ids) {
      if (this.closed.has(id)) continue;
      const run = this.read(id);
      const as = closedAs(run);
      if (!run || !as) continue;
      const ticket = as === "discarded" ? undefined : run.inputs?.ticket;
      const past = { id, startedAt: run.createdAt, workedMs: workedMs(run, run.updatedAt ?? run.createdAt), stats: run.stats ?? { tokens: 0, cost: 0 } };
      this.closed.set(id, { ...(ticket ? { ticket } : {}), at: run.finishedAt ?? run.updatedAt ?? 0, past });
    }
    const dir = join(this.repo, BOARD_DIR, "auto");
    for (const id of savedIds(dir)) {
      if (this.passes.has(id)) continue;
      try {
        const pass = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as AutoPass;
        if (pass.closed) this.passes.set(id, pass.closed === "discarded" ? pass.tickets.flatMap((t) => (t.result === "merged" && t.run ? [t.run] : [])) : []);
      } catch {
        // broken, or being written: next time
      }
    }
    // what a discarded pass merged did not do the ticket: its branch was deleted
    const dropped = new Set([...this.passes.values()].flat());
    this.last = new Map();
    for (const [id, { ticket, at }] of this.closed) {
      if (ticket === undefined || dropped.has(id)) continue;
      const other = this.last.get(ticket);
      if (other === undefined || at > this.closed.get(other)!.at) this.last.set(ticket, id);
    }
  }
}
