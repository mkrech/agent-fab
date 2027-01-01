// Control server: serves a RunManager on a Unix socket (see protocol.ts). Runs inside the agent-fab
// process next to the TUI; both act on the same manager, so the board shows every change at once.

import { type AutoPass, type AutoPilot, type AutoPreview, type AutoStartOptions, shownPasses } from "../board/auto.ts";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { type Backlog, type Ticket, ticketStartBlocker } from "../board/backlog.ts";
import type { RunManager, RunShell } from "../board/manager.ts";
import { findTicketWorkflow, workflowFileName, workflowOf, workflowProblem } from "../board/ticket-workflow.ts";
import { DEFAULT_FEATURE, createTicket, ticketFeatures } from "../board/new-ticket.ts";
import type { QuestionAnswer, RunState } from "../engine/types.ts";
import { type VersionInfo, CURRENT } from "../version.ts";
import {
  type AnswerParams,
  BOARD_CALLS,
  type BoardEvent,
  type BoardInfo,
  type CreateTicketParams,
  type CreateTicketResult,
  PROTOCOL_VERSION,
  type RunSummary,
  type ShellEvent,
  type ShellOutput,
  type StartTicketParams,
  lineReader,
  runDetails,
  socketDir,
  socketPath,
  summarizeRun,
  summarizeTicket,
} from "./protocol.ts";

/** Minimum gap between two "runs" events; the stats of a streaming run change many times a second */
const PUSH_INTERVAL_MS = 250;

export interface ControlServer {
  readonly path: string;
  /** Connected TUIs (subscribe_board), for the daemon's idle timeout */
  readonly boardClients: number;
  close(): Promise<void>;
}

/** Parameters of auto_preview / auto_start (feature, limits) and auto_stop, auto_resume, auto_merge, auto_deliver, auto_discard (pass) */
interface AutoParams {
  feature?: unknown;
  maxTickets?: unknown;
  hours?: unknown;
  tickets?: unknown;
  pass?: unknown;
}

export interface ControlServerOptions {
  demo?: boolean;
  /** Socket path; default socketPath(manager.repo) */
  path?: string;
  /** Version the server reports in hello (tests); default the package's own */
  version?: VersionInfo;
  /** The board's backlog; without it backlog returns no tickets and start_ticket is refused */
  backlog?: Backlog;
  /** The ticket autopilot (the daemon's); without it the auto_ requests are refused */
  auto?: AutoPilot;
  /**
   * Served by the daemon (agent-fab serve): also serve the board to TUIs (subscribe_board,
   * watch_log, call) and accept shutdown, which calls this
   */
  daemon?: { onShutdown: () => void };
}

/** A ticket by id ("calc/03"), path, or number when only one feature has it ("03", "3") */
export function findTicket(tickets: readonly Ticket[], query: string): Ticket {
  const q = query.trim().replace(/^#/, "");
  const exact = tickets.find((t) => t.id === q || t.path === q);
  if (exact) return exact;
  const num = /^\d{1,4}$/.test(q) ? q.padStart(2, "0") : undefined;
  const byNumber = num ? tickets.filter((t) => t.number === num) : [];
  if (byNumber.length === 1) return byNumber[0]!;
  if (byNumber.length > 1) throw new Error(`Ticket ${q} exists in several features: ${byNumber.map((t) => t.id).join(", ")}; name one`);
  throw new Error(`No ticket ${q} in the backlog`);
}

const stringList = (value: unknown, name: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`create_ticket: ${name} must be a list of strings`);
  return (value as string[]).map((v) => v.trim()).filter(Boolean);
};

/**
 * A new backlog ticket, written and committed as n on the board does it. The feature defaults to
 * the most recently changed ticket folder, else "backlog"; blockers are numbers of that feature.
 */
export async function createTicketOnBoard(
  manager: RunManager,
  backlog: Backlog,
  params: CreateTicketParams,
  options: { demo?: boolean } = {},
): Promise<CreateTicketResult> {
  if (typeof params.title !== "string" || !params.title.trim()) throw new Error("create_ticket needs a title");
  for (const key of ["feature", "what", "workflow"] as const) {
    if (params[key] !== undefined && typeof params[key] !== "string") throw new Error(`create_ticket: ${key} must be a string`);
  }
  const blockedBy = stringList(params.blockedBy, "blockedBy")?.map((b) => b.replace(/^#/, ""));
  for (const b of blockedBy ?? []) {
    if (!/^\d+$/.test(b)) throw new Error(`create_ticket: blockedBy takes ticket numbers of the same feature (e.g. "02"), not "${b}"`);
  }
  const workflow = params.workflow?.trim() ? workflowFileName(findTicketWorkflow(params.workflow, manager.listWorkflows())) : undefined;
  const feature = params.feature?.trim() || ticketFeatures(manager.repo)[0] || DEFAULT_FEATURE;
  const created = await createTicket(
    manager.repo,
    { feature, title: params.title, what: params.what, criteria: stringList(params.criteria, "criteria"), blockedBy, ...(workflow ? { workflow } : {}) },
    { noGit: options.demo },
  );
  await backlog.refresh();
  const ticket = findTicket(backlog.all(), created.id);
  const runs = manager.list();
  const blocker = ticketStartBlocker(ticket, runs) ?? (await manager.sandboxBlocker());
  return {
    ticket: summarizeTicket(ticket, runs, blocker, true),
    committed: created.committed,
    ...(created.notCommittedReason ? { notCommittedReason: created.notCommittedReason } : {}),
  };
}

/** Start the run of a ticket with its workflow, as s on the board does with ⏎ */
export async function startTicket(manager: RunManager, backlog: Backlog, query: string, auto?: AutoPilot): Promise<{ run: RunSummary; ticket: Ticket }> {
  await backlog.refresh();
  const ticket = findTicket(backlog.all(), query);
  // merged in an open pass, or one a running pass takes in turn: not by hand
  const elsewhere = new Map([...((await auto?.held()) ?? []), ...((await auto?.planned()) ?? [])]);
  const blocker = ticketStartBlocker(ticket, manager.list(), elsewhere) ?? (await manager.sandboxBlocker());
  if (blocker) throw new Error(blocker);
  const workflow = ticketsWorkflow(ticket, manager);
  const title = `${ticket.number}: ${ticket.title}`;
  const state = await manager.createRun(workflow.path, title, { task: title, ticket: ticket.path });
  return { run: summarizeRun(state), ticket };
}

/** The workflow a ticket runs; the error names the ticket */
function ticketsWorkflow(ticket: Ticket, manager: RunManager) {
  try {
    return workflowOf(ticket, manager.listWorkflows());
  } catch (err) {
    throw new Error(`Ticket ${ticket.number}: ${(err as Error).message}`);
  }
}

/** Is something listening on the socket? (false for a file left over from a crash) */
export function socketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/** Turn an answer from a client into the board's answer for the open question */
export function resolveAnswer(manager: RunManager, params: AnswerParams): QuestionAnswer {
  const run = manager.get(params.run);
  if (!run) throw new Error(`No run ${params.run} on this board`);
  const q = run.state.pending;
  if (!q) throw new Error(`Run ${params.run} has no open question (status: ${run.state.status})`);
  if (params.question && params.question !== q.id) throw new Error(`Run ${params.run} has a newer question: ${q.title}`);
  const text = params.text?.trim() || undefined;
  const choice = params.choice?.trim();
  const list = q.options.map((o) => (o.key ? `[${o.key}] ${o.text}` : o.text)).join(", ");
  if (choice) {
    const lower = choice.toLowerCase();
    const option =
      q.options.find((o) => o.key !== undefined && o.key === choice.toUpperCase()) ??
      q.options.find((o) => o.text.toLowerCase() === lower) ??
      q.options.find((o) => o.value.toLowerCase() === lower);
    if (!option) throw new Error(`"${choice}" is not an option of "${q.title}". Options: ${list || "none (free text)"}`);
    return { value: option.value, ...(text ? { text } : {}) };
  }
  if (!text) throw new Error(`Give a choice${q.freeform ? " or a text" : ""} for "${q.title}"${list ? `. Options: ${list}` : ""}`);
  if (!q.freeform && q.options.length > 0) throw new Error(`"${q.title}" needs a choice: ${list}`);
  return { text };
}

export async function startControlServer(manager: RunManager, options: ControlServerOptions = {}): Promise<ControlServer> {
  const path = options.path ?? socketPath(manager.repo);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // some systems (BSD, macOS) ignore a socket's own mode on connect: the directory is what protects it
  if (dir === socketDir()) chmodSync(dir, 0o700);
  if (existsSync(path)) {
    // the repo lock keeps a second board away; a live socket here means the lock was bypassed
    if (await socketAlive(path)) throw new Error(`Another agent-fab already serves ${manager.repo} (${path})`);
    unlinkSync(path);
  }

  const version = options.version ?? CURRENT;
  const info: BoardInfo = {
    protocol: PROTOCOL_VERSION,
    repo: manager.repo,
    // the demo's repo is a temporary directory; its name says nothing
    repoName: options.demo ? "demo" : manager.repoName,
    pid: process.pid,
    startedAt: Date.now(),
    demo: options.demo ?? false,
    ...(version.version ? { version: version.version } : {}),
    ...(version.commit ? { commit: version.commit } : {}),
    ...(version.sources ? { sources: true } : {}),
    daemon: options.daemon !== undefined,
    ...(!options.demo && manager.defaultAgent ? { agent: manager.defaultAgent } : {}),
    sandbox: manager.sandbox,
    ...(manager.sandboxHosts.length > 0 ? { sandboxHosts: [...manager.sandboxHosts] } : {}),
  };
  /** Are the run's files still there? undefined where there are none (the demo) */
  const filesThere = (s: RunState) => (manager.usesGit ? manager.filesThere(s) : undefined);
  const runs = (): RunSummary[] => manager.list().filter((s) => !s.merged).map((s) => summarizeRun(s, filesThere(s)));

  const subscribers = new Set<Socket>();
  const connections = new Set<Socket>();
  const send = (socket: Socket, msg: unknown) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(msg)}\n`);
  };

  // ---- events: at most one per PUSH_INTERVAL_MS, only when something changed
  let lastPushed = "";
  let pushTimer: NodeJS.Timeout | undefined;
  let lastPushAt = 0;
  // ---- for TUIs of the daemon: run states (changed ones only) and the logs they watch
  const boardSubscribers = new Set<Socket>();
  const lastBoard = new Map<string, string>();
  let lastBoardMeta = "";
  const logWatches = new Map<Socket, Map<string, { next: number; lastLength: number }>>();
  /** Shells in the boxes of runs, by the session a client named; without `shell` it is still opening */
  type ShellSession = { socket: Socket; shell?: RunShell };
  const shellSessions = new Map<string, ShellSession>();
  const closeShell = async (session: string): Promise<void> => {
    const shell = shellSessions.get(session)?.shell;
    shellSessions.delete(session);
    // it ends only when all it wrote was read, also what waited for a slow client
    shell?.stdout.resume();
    shell?.stderr.resume();
    await shell?.stop().catch(() => {});
  };
  const closeShellsOf = (socket: Socket) => Promise.all([...shellSessions].filter(([, entry]) => entry.socket === socket).map(([session]) => closeShell(session)));
  const steerable = () => manager.list().filter((s) => s.status === "running" && manager.canSteer(s.id)).map((s) => s.id);
  const autoPart = () => (options.auto ? { auto: shownPasses(options.auto.list()) } : {});
  const fullBoard = (): BoardEvent => {
    const states = manager.list();
    for (const s of states) lastBoard.set(s.id, JSON.stringify(s));
    return {
      event: "board",
      ids: states.map((s) => s.id),
      changed: states,
      models: manager.models,
      steerable: steerable(),
      unreadable: manager.unreadableRuns(),
      ...autoPart(),
    };
  };
  const pushBoard = () => {
    if (boardSubscribers.size === 0) return;
    const states = manager.list();
    const ids = states.map((s) => s.id);
    const changed: string[] = [];
    for (const s of states) {
      const json = JSON.stringify(s);
      if (lastBoard.get(s.id) === json) continue;
      lastBoard.set(s.id, json);
      changed.push(json);
    }
    for (const id of [...lastBoard.keys()]) if (!ids.includes(id)) lastBoard.delete(id);
    const meta = JSON.stringify({ ids, models: manager.models, steerable: steerable(), unreadable: manager.unreadableRuns(), ...autoPart() });
    if (changed.length === 0 && meta === lastBoardMeta) return;
    lastBoardMeta = meta;
    // the states are JSON already: splice them in instead of stringifying them again
    const line = `${meta.slice(0, -1)},"event":"board","changed":[${changed.join(",")}]}\n`;
    for (const s of boardSubscribers) if (!s.destroyed) s.write(line);
  };
  /** Log entries of a run from the client's next one on; the last one sent again if it grew */
  const logUpdate = (runId: string, watch: { next: number; lastLength: number }, all = false): { event: "log"; run: string; start: number; entries: unknown[] } | undefined => {
    const run = manager.get(runId);
    if (!run) return undefined;
    const base = run.logDropped ?? 0;
    const total = base + run.log.length;
    const lastLength = run.log.at(-1)?.text.length ?? 0;
    if (!all && total === watch.next && lastLength === watch.lastLength) return undefined;
    const start = all || watch.next === 0 ? base : Math.max(base, watch.next - 1);
    watch.next = total;
    watch.lastLength = lastLength;
    return { event: "log", run: runId, start, entries: run.log.slice(start - base) };
  };
  const pushLogs = () => {
    for (const [socket, watches] of logWatches) {
      for (const [runId, watch] of watches) {
        const update = logUpdate(runId, watch);
        if (update) send(socket, update);
      }
    }
  };

  const push = () => {
    pushTimer = undefined;
    lastPushAt = Date.now();
    pushBoard();
    pushLogs();
    if (subscribers.size === 0) return;
    const event = JSON.stringify({ event: "runs", runs: runs() });
    if (event === lastPushed) return;
    lastPushed = event;
    for (const s of subscribers) if (!s.destroyed) s.write(`${event}\n`);
  };
  const schedulePush = () => {
    if (pushTimer) return;
    pushTimer = setTimeout(push, Math.max(0, PUSH_INTERVAL_MS - (Date.now() - lastPushAt)));
  };
  const unsubscribe = manager.subscribe(schedulePush);
  const unsubscribeAuto = options.auto?.subscribe(schedulePush);

  const handle = (socket: Socket, msg: { id?: unknown; method?: unknown; params?: unknown }) => {
    const id = typeof msg.id === "number" ? msg.id : 0;
    try {
      switch (msg.method) {
        case "hello":
          return send(socket, { id, result: info });
        case "list":
          return send(socket, { id, result: runs() });
        case "subscribe":
          subscribers.add(socket);
          send(socket, { id, result: true });
          return send(socket, { event: "runs", runs: runs() });
        case "backlog": {
          const backlog = options.backlog;
          if (!backlog) return send(socket, { id, result: [] });
          const which = (msg.params as { ticket?: string } | undefined)?.ticket;
          void backlog.refresh().then(
            async () => {
              const runs = manager.list();
              const held = await options.auto?.held();
              const workflows = manager.listWorkflows();
              const sandbox = await manager.sandboxBlocker();
              const blocker = (t: Ticket) => {
                const why = ticketStartBlocker(t, runs, held);
                const problem = why ? undefined : workflowProblem(t, workflows);
                if (problem) return `Ticket ${t.number}: ${problem}`;
                if (why) return why;
                return sandbox;
              };
              const tickets = which ? [findTicket(backlog.all(), which)] : backlog.open();
              send(socket, { id, result: tickets.map((t) => summarizeTicket(t, runs, blocker(t), which !== undefined)) });
            },
          ).catch((err: Error) => send(socket, { id, error: { message: err.message } }));
          return;
        }
        case "start_ticket": {
          const backlog = options.backlog;
          if (!backlog) throw new Error("This board has no backlog");
          const params = (msg.params ?? {}) as StartTicketParams;
          if (typeof params.ticket !== "string") throw new Error("start_ticket needs params.ticket");
          void startTicket(manager, backlog, params.ticket, options.auto).then(
            ({ run, ticket }) => send(socket, { id, result: { run, ticket: summarizeTicket(ticket, manager.list(), undefined) } }),
            (err: Error) => send(socket, { id, error: { message: err.message } }),
          );
          return;
        }
        case "auto_list":
          return send(socket, { id, result: options.auto?.list() ?? [] });
        case "auto_preview":
        case "auto_start":
        case "auto_stop":
        case "auto_resume":
        case "auto_merge":
        case "auto_deliver":
        case "auto_discard": {
          const auto = options.auto;
          if (!auto) {
            throw new Error(
              options.demo
                ? "The demo board has no autopilot: it only runs in the repo's daemon"
                : "This board has no autopilot (only the daemon has one)",
            );
          }
          const params = (msg.params ?? {}) as AutoParams;
          const method = msg.method;
          const run = (): Promise<AutoPass | AutoPreview> => {
            if (method === "auto_start" || method === "auto_preview") {
              if (typeof params.feature !== "string" || !params.feature.trim()) throw new Error(`${method} needs params.feature`);
              const limits: AutoStartOptions = {};
              for (const key of ["maxTickets", "hours"] as const) {
                const value = params[key];
                if (value === undefined) continue;
                if (typeof value !== "number") throw new Error(`${method}: ${key} must be a number`);
                limits[key] = value;
              }
              if (params.tickets !== undefined) {
                if (!Array.isArray(params.tickets) || !params.tickets.every((t) => typeof t === "string")) throw new Error(`${method}: tickets must be a list of ticket ids or numbers`);
                limits.tickets = params.tickets;
              }
              return method === "auto_start" ? auto.start(params.feature.trim(), limits) : auto.preview(params.feature.trim(), limits);
            }
            if (typeof params.pass !== "string") throw new Error(`${method} needs params.pass`);
            const actions = { auto_stop: auto.stop, auto_resume: auto.resume, auto_merge: auto.merge, auto_deliver: auto.deliver, auto_discard: auto.discard } as const;
            return actions[method].call(auto, params.pass);
          };
          void Promise.resolve()
            .then(run)
            .then(
              (pass) => send(socket, { id, result: pass }),
              (err: Error) => send(socket, { id, error: { message: err.message } }),
            );
          return;
        }
        case "create_ticket": {
          const backlog = options.backlog;
          if (!backlog) throw new Error("This board has no backlog");
          void createTicketOnBoard(manager, backlog, (msg.params ?? {}) as CreateTicketParams, { demo: options.demo }).then(
            (result) => send(socket, { id, result }),
            (err: Error) => send(socket, { id, error: { message: err.message } }),
          );
          return;
        }
        case "run": {
          const runId = (msg.params as { run?: unknown } | undefined)?.run;
          if (typeof runId !== "string") throw new Error("run needs params.run");
          const state = manager.get(runId)?.state;
          if (!state || state.merged) throw new Error(`Run ${runId} not found`);
          return send(socket, { id, result: runDetails(state, filesThere(state)) });
        }
        case "answer": {
          const params = (msg.params ?? {}) as AnswerParams;
          if (typeof params.run !== "string") throw new Error("answer needs params.run");
          const answer = resolveAnswer(manager, params);
          if (!manager.answer(params.run, answer)) throw new Error(`Run ${params.run} no longer waits for an answer`);
          return send(socket, { id, result: { ok: true } });
        }
        case "subscribe_board":
        case "watch_log":
        case "unwatch_log":
        case "shell_start":
        case "shell_input":
        case "shell_eof":
        case "shell_close":
        case "call":
        case "shutdown":
          if (!options.daemon) throw new Error(`${msg.method} is only served by agent-fab serve`);
          return handleDaemon(socket, id, msg.method, msg.params);
        default:
          throw new Error(`Unknown method: ${String(msg.method)}`);
      }
    } catch (err) {
      send(socket, { id, error: { message: (err as Error).message } });
    }
  };

  /** Opens a shell in a run's box and passes on what it writes, until it ends */
  const startShell = async (socket: Socket, id: number, run: string, session: string) => {
    const entry: ShellSession = { socket };
    const isOpen = () => shellSessions.get(session) === entry;
    const tell = (output: ShellOutput) => send(socket, { event: "shell", session, ...output } satisfies ShellEvent);
    shellSessions.set(session, entry);
    try {
      const shell = await manager.openShell(run);
      if (!isOpen()) {
        void shell.stop().catch(() => {});
        throw new Error("the shell was closed before it opened");
      }
      entry.shell = shell;
      send(socket, { id, result: true });
      for (const stream of ["stdout", "stderr"] as const) {
        const from = shell[stream];
        from.on("data", (chunk: Buffer | string) => {
          if (!isOpen()) return;
          tell({ stream, data: Buffer.from(chunk).toString("base64") });
          // a terminal that is slower than the shell must not fill the daemon's memory
          if (!socket.writableNeedDrain) return;
          from.pause();
          socket.once("drain", () => from.resume());
        });
      }
      const { code, signal, error } = await shell.exit.catch((err: Error) => ({ code: null, signal: null, error: err }));
      tell({ stream: "exit", code, signal, ...(error ? { error: error.message } : {}) });
    } catch (err) {
      send(socket, { id, error: { message: (err as Error).message } });
    } finally {
      if (isOpen()) shellSessions.delete(session);
    }
  };

  const handleDaemon = (socket: Socket, id: number, method: string, params: unknown) => {
    const p = (params ?? {}) as { run?: unknown; name?: unknown; args?: unknown; session?: unknown; data?: unknown };
    switch (method) {
      case "subscribe_board":
        boardSubscribers.add(socket);
        send(socket, { id, result: true });
        return send(socket, fullBoard());
      case "watch_log": {
        if (typeof p.run !== "string") throw new Error("watch_log needs params.run");
        let watches = logWatches.get(socket);
        if (!watches) logWatches.set(socket, (watches = new Map()));
        const watch = { next: 0, lastLength: 0 };
        watches.set(p.run, watch);
        send(socket, { id, result: true });
        return send(socket, logUpdate(p.run, watch, true) ?? { event: "log", run: p.run, start: 0, entries: [] });
      }
      case "unwatch_log":
        if (typeof p.run === "string") logWatches.get(socket)?.delete(p.run);
        return send(socket, { id, result: true });
      case "shell_start":
        if (typeof p.run !== "string" || typeof p.session !== "string") throw new Error("shell_start needs params.run and params.session");
        if (shellSessions.has(p.session)) throw new Error("this shell session exists already");
        return void startShell(socket, id, p.run, p.session);
      case "shell_input":
      case "shell_eof": {
        const stdin = shellSessions.get(String(p.session))?.shell?.stdin;
        if (stdin?.writable) {
          if (method === "shell_eof") stdin.end();
          else stdin.write(Buffer.from(String(p.data), "base64"));
        }
        return send(socket, { id, result: true });
      }
      case "shell_close":
        void closeShell(String(p.session));
        return send(socket, { id, result: true });
      case "call": {
        const name = p.name as (typeof BOARD_CALLS)[number];
        if (!BOARD_CALLS.includes(name)) throw new Error(`Unknown board call: ${String(p.name)}`);
        const args = Array.isArray(p.args) ? (p.args as unknown[]) : [];
        const fn = manager[name] as (...a: unknown[]) => unknown;
        void Promise.resolve()
          .then(() => fn.apply(manager, args))
          .then(
            (result) => send(socket, { id, result: result ?? null }),
            (err: Error) => send(socket, { id, error: { message: err.message } }),
          );
        return;
      }
      case "shutdown":
        send(socket, { id, result: true });
        return options.daemon!.onShutdown();
    }
  };

  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader(
        (msg) => handle(socket, (msg ?? {}) as Record<string, unknown>),
        () => send(socket, { id: 0, error: { message: "Invalid JSON" } }),
      ),
    );
    socket.on("close", () => {
      subscribers.delete(socket);
      boardSubscribers.delete(socket);
      logWatches.delete(socket);
      void closeShellsOf(socket);
      connections.delete(socket);
    });
    socket.on("error", () => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  chmodSync(path, 0o600);

  // on process.exit without close(): remove the socket, so clients do not find a dead board
  const removeOnExit = () => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  };
  process.on("exit", removeOnExit);

  let closed = false;
  return {
    path,
    get boardClients() {
      return boardSubscribers.size;
    },
    async close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      unsubscribeAuto?.();
      if (pushTimer) clearTimeout(pushTimer);
      process.off("exit", removeOnExit);
      await Promise.all([...shellSessions.keys()].map(closeShell));
      for (const s of connections) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeOnExit();
    },
  };
}
