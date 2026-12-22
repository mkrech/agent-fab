// The log of a run on disk: .board/runs/<id>.log.jsonl, one log entry per line.
// Entries are written in batches while the run works; a crash loses at most the last 2 seconds.
// A cut-off last line is ignored when the file is read, and the file is capped at about 10 MB by
// dropping its oldest lines.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LogEntry } from "../engine/types.ts";
import { writeFileAtomic } from "./atomic.ts";

/** The log file of a run stays below this many bytes; when it is full, the oldest lines go */
export const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;

/** Entries are collected at most this long before they are written (a crash loses at most 2 seconds) */
export const LOG_FLUSH_MS = 1000;

/** Flush early when this much is buffered, so a fast command does not grow memory without bound */
const MAX_BATCH_BYTES = 256 * 1024;

/** While writes keep failing, buffered entries are capped to this much (the oldest go first) */
export const MAX_LOG_PENDING_BYTES = 1024 * 1024;

/** When the log file is full, trim it to this fraction of its limit so it does not rewrite on every flush */
const TRIM_TO_RATIO = 0.8;

/** The log file of a run: `.board/runs/<id>.log.jsonl` */
export function logFileOf(boardDir: string, id: string): string {
  return join(boardDir, "runs", `${id}.log.jsonl`);
}

/** How long the log of a merged or delivered run stays after it ended */
export const LOG_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function closedForCleanup(run: Record<string, unknown>): "merged" | "delivered" | undefined {
  if (run.closed === "merged" || run.closed === "delivered") return run.closed;
  // older run files have only merged: true
  if (run.closed === undefined && run.merged === true) return "merged";
  return undefined;
}

function endedAt(run: Record<string, unknown>): number {
  if (typeof run.finishedAt === "number") return run.finishedAt;
  if (typeof run.updatedAt === "number") return run.updatedAt;
  if (typeof run.createdAt === "number") return run.createdAt;
  return 0;
}

/**
 * Delete log files the daemon no longer needs: of merged and delivered runs that ended more than
 * 30 days ago, and logs that belong to no run file. Run files stay, and logs of runs still on
 * the board are never deleted. Returns the deleted log files.
 */
export function cleanupLogs(boardDir: string, now = Date.now()): string[] {
  const dir = join(boardDir, "runs");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const deleted: string[] = [];
  const remove = (file: string) => {
    try {
      rmSync(file, { force: true });
      rmSync(`${file}.tmp`, { force: true });
      deleted.push(file);
    } catch {
      // best effort: the daemon starts either way
    }
  };
  for (const name of names) {
    if (!name.endsWith(".log.jsonl")) continue;
    const file = join(dir, name);
    const id = name.slice(0, -".log.jsonl".length);
    const runFile = join(dir, `${id}.json`);
    if (!existsSync(runFile)) {
      remove(file);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(runFile, "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const run = parsed as Record<string, unknown>;
    if (!closedForCleanup(run)) continue;
    if (now - endedAt(run) > LOG_KEEP_MS) remove(file);
  }
  return deleted;
}

/** Is `entry` shaped like a log entry? Used to ignore a cut-off or broken line when reading */
function isLogEntry(value: unknown): value is LogEntry {
  if (!value || typeof value !== "object") return false;
  const e = value as Partial<LogEntry>;
  return typeof e.t === "number" && typeof e.nodeId === "string" && typeof e.kind === "string" && typeof e.text === "string";
}

/** The entries in a log file; a cut-off or broken last line is skipped, the rest still counts */
export function readLogFile(file: string): LogEntry[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as unknown;
      if (isLogEntry(entry)) entries.push(entry);
    } catch {
      // a cut-off line (e.g. from a crash while writing): the rest of the file is still readable
    }
  }
  return entries;
}

function endsWithNewline(file: string, size: number): boolean {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(1);
    const read = readSync(fd, buf, 0, 1, size - 1);
    return read === 1 && buf[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Shorten one oversized entry to its tail so its JSON line still fits under `maxBytes` */
function truncateLine(line: string, maxBytes: number): string {
  let entry: LogEntry;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isLogEntry(parsed)) return "";
    entry = parsed;
  } catch {
    return "";
  }
  const fits = (text: string) => Buffer.byteLength(`${JSON.stringify({ ...entry, text })}\n`) <= maxBytes;
  if (fits(entry.text)) return `${JSON.stringify(entry)}\n`;
  let lo = 0;
  let hi = entry.text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(entry.text.slice(-mid))) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) return "";
  return `${JSON.stringify({ ...entry, text: entry.text.slice(-lo) })}\n`;
}

/** Keep the newest complete lines of `text` that fit in `maxBytes` (oldest ones go first) */
function tailLines(text: string, maxBytes: number): string {
  const lines = text.split("\n").filter((l) => l.length > 0);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const withBreak = `${line}\n`;
    const size = Buffer.byteLength(withBreak);
    if (size > maxBytes) {
      if (kept.length === 0) {
        const cut = truncateLine(line, maxBytes);
        if (cut) kept.unshift(cut);
      }
      break;
    }
    if (bytes + size > maxBytes) break;
    kept.unshift(withBreak);
    bytes += size;
  }
  return kept.join("");
}

/** Append `data` (complete JSON lines ending in \n) to `file`, dropping the oldest lines when the file is full */
export function appendLogData(file: string, data: string, maxBytes = MAX_LOG_FILE_BYTES): void {
  mkdirSync(dirname(file), { recursive: true });
  let size = 0;
  try {
    size = statSync(file).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  let add = data;
  // a crash may have left a cut-off last line without a line break: keep it on a line of its own
  if (size > 0 && !endsWithNewline(file, size)) add = `\n${add}`, size += 1;
  const addBytes = Buffer.byteLength(add);
  if (size + addBytes <= maxBytes) {
    appendFileSync(file, add);
    return;
  }
  const existing = size > 0 ? readFileSync(file, "utf8") : "";
  // Leave headroom below the limit: the next flushes append again instead of rewriting the whole file
  const trimTo = Math.max(1, Math.floor(maxBytes * TRIM_TO_RATIO));
  writeFileAtomic(file, tailLines(existing + add, trimTo));
}

type Timer = ReturnType<typeof setTimeout>;

/** One run's log file: collects entries and writes them in batches */
export class RunLogFile {
  private readonly file: string;
  private readonly runId: string;
  private readonly report: (message: string) => void;
  private readonly maxBytes: number;
  private readonly flushMs: number;
  private pending: string[] = [];
  private pendingBytes = 0;
  private timer: Timer | undefined;
  private failed = false;
  private closed = false;

  constructor(file: string, runId: string, report: (message: string) => void, options: { maxBytes?: number; flushMs?: number } = {}) {
    this.file = file;
    this.runId = runId;
    this.report = report;
    this.maxBytes = options.maxBytes ?? MAX_LOG_FILE_BYTES;
    this.flushMs = options.flushMs ?? LOG_FLUSH_MS;
  }

  /** Add an entry to the next batch */
  append(entry: LogEntry): void {
    if (this.closed) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.pending.push(line);
    this.pendingBytes += Buffer.byteLength(line);
    if (this.failed) this.trimPending();
    if (this.pendingBytes >= MAX_BATCH_BYTES && !this.failed) this.flush();
    else this.schedule(this.failed);
  }

  private schedule(retry = false): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.flushMs);
    if (retry) this.timer.unref?.();
  }

  /** Drop the oldest buffered entries when a persistent failure has let the buffer grow too far */
  private trimPending(): void {
    const limit = Math.min(MAX_LOG_PENDING_BYTES, this.maxBytes);
    while (this.pending.length > 0 && this.pendingBytes > limit) {
      const line = this.pending.shift()!;
      this.pendingBytes -= Buffer.byteLength(line);
    }
  }

  /** Write what is buffered now; a failed write is reported once until one succeeds again */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.length === 0) return;
    const batch = this.pending;
    const batchBytes = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    try {
      appendLogData(this.file, batch.join(""), this.maxBytes);
      this.failed = false;
    } catch (err) {
      if (!this.failed) {
        this.failed = true;
        this.report(`could not write log of run ${this.runId} to ${this.file}: ${(err as Error).message}`);
      }
      // keep the entries for the next try, before anything newer, but bounded
      this.pending = [...batch, ...this.pending];
      this.pendingBytes = batchBytes + this.pendingBytes;
      this.trimPending();
      if (this.pending.length > 0) this.schedule(true);
    }
  }

  /** Flush and stop writing (a run that was merged or delivered keeps its log file) */
  close(): void {
    this.closed = true;
    this.flush();
  }

  /** Stop writing and delete the log file (a discarded run) */
  remove(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = [];
    this.pendingBytes = 0;
    try {
      rmSync(this.file, { force: true });
      rmSync(`${this.file}.tmp`, { force: true });
    } catch {
      // best effort: the run is discarded either way
    }
  }
}
