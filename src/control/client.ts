// Control client: talks to a running agent-fab over its socket (see protocol.ts). Used by the pi
// extension; has no dependencies besides Node.

import { randomUUID } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import type { AutoAction, AutoPass, AutoPreview, AutoStartOptions } from "../board/auto.ts";
import type { CopiedFiles } from "../exec/box-files.ts";
import type { SandboxExit } from "../exec/sandbox.ts";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { type AnswerParams, type BoardCall, type BoardInfo, type CreateTicketParams, type CreateTicketResult, type RunDetails, type RunSummary, type RunsEvent, type ShellEvent, type TicketSummary, lineReader, socketDir } from "./protocol.ts";

const DEFAULT_TIMEOUT_MS = 3000;
/** Starting a run may repeat the model check first, which waits up to a minute for an answer */
const START_TIMEOUT_MS = 120_000;
/** Opening a box may prepare its image first, and copying a big repo out of one takes its time */
const BOX_TIMEOUT_MS = 30 * 60_000;

/** What a shell in a run's box reads and writes here */
export interface ShellIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Ends the shell */
  signal?: AbortSignal;
}

/** The board is connected but did not answer a request in time: busy, or the machine slept */
export class NoAnswerError extends Error {}

export class BoardClient {
  readonly path: string;
  private readonly socket: Socket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly eventListeners = new Set<(e: RunsEvent) => void>();
  private readonly anyEventListeners = new Set<(e: Record<string, unknown>) => void>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  private constructor(path: string, socket: Socket) {
    this.path = path;
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader(
        (raw) => this.dispatch(raw as Record<string, unknown>),
        () => {},
      ),
    );
    socket.on("close", () => this.handleClose());
    socket.on("error", () => socket.destroy());
  }

  static connect(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<BoardClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timeout connecting to ${path}`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(new BoardClient(path, socket));
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private dispatch(msg: Record<string, unknown>): void {
    if (typeof msg.event === "string") {
      if (msg.event === "runs") for (const l of this.eventListeners) l(msg as unknown as RunsEvent);
      for (const l of this.anyEventListeners) l(msg);
      return;
    }
    const id = typeof msg.id === "number" ? msg.id : -1;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const error = msg.error as { message?: string } | undefined;
    if (error) p.reject(new Error(error.message ?? "Error from agent-fab"));
    else p.resolve(msg.result);
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("agent-fab closed the connection"));
    }
    this.pending.clear();
    for (const l of this.closeListeners) l();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T>(method: string, params?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Connection to agent-fab is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NoAnswerError(`agent-fab did not answer ${method} in time`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}) })}\n`);
    });
  }

  hello(): Promise<BoardInfo> {
    return this.request("hello");
  }

  list(): Promise<RunSummary[]> {
    return this.request("list");
  }

  /** One run in full: its stages, the last agent response and command output (boards before 0.8.3 do not know it) */
  run(id: string): Promise<RunDetails> {
    return this.request("run", { run: id });
  }

  answer(params: AnswerParams): Promise<{ ok: true }> {
    return this.request("answer", params);
  }

  /** Open tickets of the board's backlog; with ticket: that one ticket, with its text */
  backlog(ticket?: string): Promise<TicketSummary[]> {
    return this.request("backlog", ticket ? { ticket } : undefined);
  }

  /** Start the run of a ticket (id, path or number) with its workflow, as s on the board does */
  startTicket(ticket: string): Promise<{ run: RunSummary; ticket: TicketSummary }> {
    return this.request("start_ticket", { ticket }, START_TIMEOUT_MS);
  }

  /** Write a new backlog ticket and commit it, as n on the board does */
  createTicket(params: CreateTicketParams): Promise<CreateTicketResult> {
    return this.request("create_ticket", params, 15_000);
  }

  /** The autopilot's passes, newest first ([] from a board without autopilot or a daemon before 0.10) */
  async autoList(): Promise<AutoPass[]> {
    return this.request<AutoPass[]>("auto_list").catch(() => []);
  }

  /**
   * What a pass over the feature would run, without starting it. With chosen tickets, it throws
   * if the daemon does not know them: it would run every ready ticket (a daemon before 0.12).
   * Every start is previewed first, so this keeps such a daemon from starting that pass.
   */
  async autoPreview(feature: string, limits: AutoStartOptions = {}): Promise<AutoPreview> {
    const plan = await this.autoRequest<AutoPreview>("auto_preview", { feature, ...limits }, 15_000);
    if (limits.tickets && !plan.only) {
      throw new Error("The daemon of this repo is too old to run only chosen tickets: restart it (agent-fab stop, then agent-fab) and try again");
    }
    return plan;
  }

  /** Start a pass over the feature's ready tickets */
  autoStart(feature: string, limits: AutoStartOptions = {}): Promise<AutoPass> {
    return this.autoRequest("auto_start", { feature, ...limits }, START_TIMEOUT_MS);
  }

  /** Stop, resume, merge, deliver or discard a pass */
  autoAction(action: AutoAction, pass: string): Promise<AutoPass> {
    // deliver: the push and the request may take the 5 minutes the daemon gives them
    return this.autoRequest(`auto_${action}`, { pass }, action === "deliver" ? 6 * 60_000 : 5 * 60_000);
  }

  /** An auto_ request; a daemon from before the autopilot says it does not know it */
  private async autoRequest<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    try {
      return await this.request<T>(method, params, timeoutMs);
    } catch (err) {
      if ((err as Error).message === `Unknown method: ${method}`) {
        throw new Error("This board's daemon runs an agent-fab without the autopilot: agent-fab stop (once no run is active), then agent-fab, to start the current one");
      }
      throw err;
    }
  }

  /**
   * A board action as the board's keys run it (merge, discard, cancel …), through the daemon:
   * the demo has none and refuses. A merge can take a while, so the timeout is generous.
   */
  call<T>(name: BoardCall, ...args: unknown[]): Promise<T> {
    return this.request<T>("call", { name, args }, 5 * 60_000);
  }

  /** Receive "runs" events; the board sends the current state right away and then on every change */
  async subscribe(listener: (e: RunsEvent) => void): Promise<void> {
    this.eventListeners.add(listener);
    await this.request("subscribe");
  }

  /** Receive every event (board, log, runs, shell); returns the stop */
  onEvent(listener: (e: Record<string, unknown>) => void): () => void {
    this.anyEventListeners.add(listener);
    return () => this.anyEventListeners.delete(listener);
  }

  /** Write the run's current files into a new folder of this machine (an absolute path; default: next to the repo) */
  files(runId: string, folder?: string): Promise<CopiedFiles> {
    return this.request("call", { name: "files" satisfies BoardCall, args: [runId, ...(folder ? [folder] : [])] }, BOX_TIMEOUT_MS);
  }

  /** Open a shell in the run's box and connect it to `io`; resolves when the shell ended */
  async shell(runId: string, io: ShellIo): Promise<Pick<SandboxExit, "code" | "signal">> {
    const session = randomUUID();
    const tell = (method: string, params = {}) => void this.request(method, { session, ...params }, 60_000).catch(() => {});
    const ended = Promise.withResolvers<Pick<SandboxExit, "code" | "signal">>();
    ended.promise.catch(() => {}); // the connection may end before anybody waits for the shell
    const stopEvents = this.onEvent((raw) => {
      if (raw.event !== "shell" || raw.session !== session) return;
      const event = raw as unknown as ShellEvent;
      if (event.stream !== "exit") io[event.stream].write(Buffer.from(event.data, "base64"));
      else if (event.error) ended.reject(new Error(event.error));
      else ended.resolve({ code: event.code, signal: event.signal });
    });
    const stopClose = this.onClose(() => ended.reject(new Error("agent-fab closed the connection")));
    const onData = (chunk: Buffer | string) => tell("shell_input", { data: Buffer.from(chunk).toString("base64") });
    const onEnd = () => tell("shell_eof");
    const close = () => tell("shell_close");
    io.signal?.addEventListener("abort", close);
    try {
      await this.request("shell_start", { run: runId, session }, BOX_TIMEOUT_MS);
      if ((io.stdin as { readableEnded?: boolean }).readableEnded) onEnd();
      io.stdin.on("data", onData).once("end", onEnd);
      return await ended.promise;
    } catch (err) {
      close();
      throw err;
    } finally {
      stopEvents();
      stopClose();
      io.signal?.removeEventListener("abort", close);
      io.stdin.off("data", onData).off("end", onEnd).pause();
    }
  }

  /** Called when the connection ends; returns the stop */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    this.socket.destroy();
    this.handleClose();
  }
}

/** Did connecting fail because nobody listens on the socket? */
export const notListening = (err: unknown): boolean => ["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "");

export interface FoundBoard {
  path: string;
  info: BoardInfo;
}

/**
 * All running boards. A socket nobody listens on (left over from a crash) is removed, so it is not
 * found again.
 */
export async function findBoards(dir = socketDir()): Promise<FoundBoard[]> {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sock"));
  } catch {
    return [];
  }
  const found = await Promise.all(
    files.map(async (f): Promise<FoundBoard | undefined> => {
      const path = join(dir, f);
      try {
        const client = await BoardClient.connect(path);
        try {
          return { path, info: await client.hello() };
        } finally {
          client.close();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
          try {
            unlinkSync(path);
          } catch {
            // removed concurrently
          }
        }
        return undefined;
      }
    }),
  );
  return found.filter((b): b is FoundBoard => b !== undefined);
}
