// The board from the shell: agent-fab tickets, start and auto, and what only looks (status, log, diff,
// watch), for scripts, cron and agents without the plugin. A thin client of the repo's daemon, like the
// tools of the pi extension; it starts the daemon when none runs, except for status and watch, which
// show what runs. What was asked for goes to stdout (with --json as JSON), the rest to stderr.
//
// The person typed the command, so nothing asks again. The agent of a run may not use it
// (startedByFab): it would steer the board it runs on. Only status answers there, too.

import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type AutoPass, type AutoStartOptions, describePlan, formatPass, shownPasses } from "./board/auto.ts";
import { diffSize, formatRunLog, formatTicket, withClient } from "./control/board-tools.ts";
import { questionNotice, watchBoards } from "./control/board-watch.ts";
import { BoardClient, type FoundBoard, NoAnswerError, findBoards, notListening } from "./control/client.ts";
import { type BoardInfo, type RunSummary, boardLabels, socketPath } from "./control/protocol.ts";
import { startedByFab } from "./env.ts";
import { parseShortstat } from "./exec/git.ts";
import { VERSION } from "./version.ts";

export const CLI_COMMANDS = ["tickets", "start", "auto", "status", "log", "diff", "watch"] as const;

/** Of the JSON of status and watch: counts up when a field goes or changes its meaning, not when one is added */
export const JSON_FORMAT = 1;

/** Stages log shows as text, unless --stages says otherwise (JSON has them all) */
const LOG_STAGES = 30;

export const EXIT = { ok: 0, failed: 1, usage: 2, question: 3 } as const;

interface Common {
  repo?: string;
  json: boolean;
}

/** Shows the boards that run, of one repo or all of them; starts no daemon */
export type ViewCommand = Common & { name: "status" | "watch"; all: boolean };

/** Talks to the repo's daemon */
export type DaemonCommand = Common & (
  | { name: "tickets"; feature?: string }
  | { name: "start"; ticket: string; wait: boolean }
  | { name: "auto"; feature: string; limits: AutoStartOptions; wait: boolean; dryRun: boolean }
  | { name: "log"; run: string; stages: number }
  | { name: "diff"; run: string; stat: boolean }
);

export type CliCommand = ViewCommand | DaemonCommand;

export const isView = (command: CliCommand): command is ViewCommand => command.name === "status" || command.name === "watch";

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The command in args (its name first); throws what is wrong with them */
export function parseCli(args: readonly string[]): CliCommand {
  const name = args[0] as (typeof CLI_COMMANDS)[number];
  const common = { repo: { type: "string" }, json: { type: "boolean", default: false } } as const;
  const wait = { type: "boolean", default: false } as const;
  const rest = args.slice(1);
  const one = (positionals: string[], what: string): string => {
    if (positionals.length !== 1 || !positionals[0]!.trim()) throw new Error(`${name} takes one ${what}${positionals.length > 1 ? `, got ${positionals.join(" ")}` : ""}`);
    return positionals[0]!.trim();
  };
  const base = (values: { repo?: string | undefined; json?: boolean | undefined }) => ({ json: values.json === true, ...(values.repo !== undefined ? { repo: values.repo } : {}) });
  if (name === "tickets") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    return { name, ...base(values), ...(positionals.length > 0 ? { feature: one(positionals, "feature") } : {}) };
  }
  if (name === "start") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, wait } });
    return { name, ...base(values), ticket: one(positionals, "ticket (e.g. calc/03)"), wait: values.wait };
  }
  if (name === "status" || name === "watch") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, all: { type: "boolean", default: false } } });
    // the repo as an argument, as agent-fab, serve and stop take it
    const repos = [...positionals, ...(values.repo !== undefined ? [values.repo] : [])];
    if (repos.length > 1) throw new Error(`${name} takes one repo, got ${repos.join(" ")}`);
    if (values.all && repos.length > 0) throw new Error(`${name} takes a repo or --all, not both`);
    return { name, json: values.json, all: values.all, ...(repos[0] !== undefined ? { repo: repos[0] } : {}) };
  }
  // as the board and the tools write it: #a3d7d8
  const runId = (positionals: string[]) => one(positionals, "run (its id, see agent-fab status)").replace(/^#/, "");
  if (name === "log") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, stages: { type: "string" } } });
    const stages = values.stages === undefined ? LOG_STAGES : Number(values.stages);
    if (!Number.isInteger(stages) || stages < 1) throw new Error("--stages needs a whole number from 1");
    return { name, ...base(values), run: runId(positionals), stages };
  }
  if (name === "diff") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, stat: { type: "boolean", default: false } } });
    return { name, ...base(values), run: runId(positionals), stat: values.stat };
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { ...common, wait, "dry-run": { type: "boolean", default: false }, only: { type: "string" }, max: { type: "string" }, hours: { type: "string" } },
  });
  const limits: AutoStartOptions = {};
  if (values.only !== undefined) {
    limits.tickets = values.only.split(",").map((t) => t.trim()).filter(Boolean);
    if (limits.tickets.length === 0) throw new Error("--only needs ticket numbers, e.g. --only 03,05");
  }
  if (values.max !== undefined) {
    limits.maxTickets = Number(values.max);
    if (!Number.isInteger(limits.maxTickets) || limits.maxTickets < 1) throw new Error("--max needs a whole number from 1");
  }
  if (values.hours !== undefined) {
    limits.hours = Number(values.hours);
    if (!Number.isFinite(limits.hours) || limits.hours <= 0) throw new Error("--hours needs a number above 0");
  }
  return { name, ...base(values), feature: one(positionals, "feature (a folder under .scratch)"), limits, wait: values.wait, dryRun: values["dry-run"] };
}

const runLine = (r: RunSummary) => `run ${r.id} ${r.title}: ${r.status}${r.error ? ` (${r.error})` : ""}`;

/** A daemon that does not answer this long is taken for hung */
const SILENCE_MS = 10 * 60_000;

/**
 * Watch the board until done returns an exit code; a daemon that stops ends it, too. One that is
 * busy for a while does not: a wait may last all night, and the machine may sleep in between.
 */
async function watch(client: BoardClient, pollMs: number, done: () => Promise<number | undefined>): Promise<number> {
  let silentSince: number | undefined;
  for (;;) {
    let code: number | undefined;
    try {
      code = await done();
      silentSince = undefined;
    } catch (err) {
      silentSince ??= Date.now();
      if (!client.isClosed && !(err instanceof NoAnswerError && Date.now() - silentSince < SILENCE_MS)) throw err;
    }
    if (client.isClosed) throw new Error("The agent-fab daemon of this repo stopped; what ran is saved as interrupted");
    if (code !== undefined) return code;
    await delay(pollMs);
  }
}

/** A run that waits for an answer: nobody else gives it, so waiting on would never end */
function waitsForAnswer(r: RunSummary, io: CliIo): number {
  io.err(`Run ${r.id} waits for an answer: ${r.question?.title ?? "see the board"}. Answer it on the board (agent-fab).`);
  return EXIT.question;
}

export interface ViewOptions {
  io: CliIo;
  /** The repo whose board is shown; not needed with all */
  repo?: string;
  /** Directory of the control sockets */
  dir?: string;
  /** Ends watch, which does not end by itself */
  signal?: AbortSignal;
}

/** Show the running boards; returns the exit code */
export function runView(command: ViewCommand, options: ViewOptions): Promise<number> {
  return command.name === "status" ? showStatus(command, options) : watchRuns(command, options);
}

const socketOf = (options: ViewOptions): string => {
  if (options.repo === undefined) throw new Error("No repo given");
  return socketPath(options.repo, options.dir);
};

/** The board on a socket; none when nobody listens */
async function boardOn(path: string): Promise<FoundBoard[]> {
  try {
    return [await withClient({ path }, async (c) => ({ path, info: await c.hello() }))];
  } catch (err) {
    if (notListening(err)) return [];
    throw err;
  }
}

async function showStatus(command: ViewCommand, options: ViewOptions): Promise<number> {
  const { io } = options;
  const found = command.all ? await findBoards(options.dir) : await boardOn(socketOf(options));
  const names = boardLabels(found.map((b) => b.info));
  const boards: { name: string; info: BoardInfo; runs: RunSummary[]; autopilot: AutoPass[] }[] = [];
  for (const b of found) {
    try {
      const [runs, passes] = await withClient(b, async (c) => [await c.list(), await c.autoList()] as const);
      boards.push({ name: names.get(b.info.repo) ?? b.info.repoName, info: b.info, runs, autopilot: shownPasses(passes) });
    } catch (err) {
      // one board that hangs or just stopped does not hide the others
      if (!command.all) throw err;
      io.err(`${b.info.repo}: ${(err as Error).message}`);
    }
  }
  if (command.json) io.out(JSON.stringify({ format: JSON_FORMAT, boards }, null, 2));
  if (boards.length === 0) {
    io.err(command.all ? "No agent-fab is running." : `No agent-fab daemon runs for ${options.repo}.`);
    return EXIT.failed;
  }
  if (!command.json) for (const { info, runs, autopilot } of boards) {
    const since = new Date(info.startedAt).toLocaleString();
    io.out(`agent-fab ${info.version ?? "?"} ${info.daemon ? "daemon" : "board without a daemon"} for ${info.repo}, PID ${info.pid}, since ${since}${info.agent ? `, agent ${info.agent}` : ""}`);
    if (info.version !== VERSION) io.out(`  this agent-fab is ${VERSION}: agent-fab stop, then agent-fab, to run it`);
    if (runs.length === 0) io.out("  no runs");
    for (const r of runs) io.out(`  ${r.id}  ${r.status.padEnd(11)} ${r.title}${r.question ? `  (waits: ${r.question.title})` : ""}`);
    if (autopilot.length > 0) io.out("  autopilot:");
    for (const p of autopilot) for (const line of formatPass(p)) io.out(`  ${line}`);
  }
  return EXIT.ok;
}

/**
 * The boards and their runs now and after every change, until the signal: with --json one line each
 * time with all of it, so a reader needs no state of its own. Boards may start and stop meanwhile.
 */
async function watchRuns(command: ViewCommand, options: ViewOptions): Promise<number> {
  const { io, signal } = options;
  if (startedByFab()) throw new Error(NOT_FOR_RUNS);
  let last: string | undefined;
  const show = () => {
    const sum = boards.summary();
    const line = command.json
      ? JSON.stringify({ format: JSON_FORMAT, boards: boards.boards() })
      : sum ? `${sum.where}: ${sum.running} running, ${sum.waiting} waiting` : `No agent-fab runs${command.all ? "" : ` for ${options.repo}`}; waiting for one`;
    if (line !== last) io.out(line);
    last = line;
  };
  const boards = watchBoards(
    { onChange: show, onQuestions: (name, runs) => void (command.json || io.out(questionNotice(name, runs))) },
    { ...(command.all ? {} : { path: socketOf(options) }), ...(options.dir !== undefined ? { dir: options.dir } : {}) },
  );
  // what watches the boards does not keep the process alive
  const alive = setInterval(() => {}, 60_000);
  try {
    await boards.ready;
    // nothing changed yet when no board runs: say that, too
    if (last === undefined) show();
    await new Promise<void>((done) => {
      if (signal?.aborted) done();
      else signal?.addEventListener("abort", () => done(), { once: true });
    });
    return EXIT.ok;
  } finally {
    clearInterval(alive);
    boards.stop();
  }
}

const NOT_FOR_RUNS = "The agent of a run cannot use the board it runs on";

/** Carry out a command on the repo's daemon; returns the exit code */
export async function runCli(
  command: DaemonCommand,
  options: { connect: () => Promise<BoardClient>; io: CliIo; pollMs?: number; note?: (info: BoardInfo) => string | undefined },
): Promise<number> {
  const { io } = options;
  const pollMs = options.pollMs ?? 2000;
  if (startedByFab()) throw new Error(NOT_FOR_RUNS);
  const client = await options.connect();
  try {
    const info = await client.hello();
    const note = options.note?.(info);
    if (note) io.err(`Note: ${note}`);
    const json = (value: unknown) => io.out(JSON.stringify(value, null, 2));

    if (command.name === "tickets") {
      const all = await client.backlog();
      const tickets = command.feature ? all.filter((t) => t.feature === command.feature) : all;
      if (command.json) json(tickets);
      else if (tickets.length > 0) for (const t of tickets) io.out(formatTicket(t).trim());
      else io.err(`No open tickets${command.feature ? ` in ${command.feature}` : ""}.`);
      return EXIT.ok;
    }

    if (command.name === "log") {
      const details = await client.run(command.run);
      if (command.json) json(details);
      else io.out(formatRunLog(info.repoName, details, command.stages));
      return EXIT.ok;
    }

    if (command.name === "diff") {
      const run = (await client.list()).find((r) => r.id === command.run);
      if (!run) throw new Error(`Run ${command.run} not found`);
      if (run.worktreeGone) throw new Error(`The worktree of run ${run.id} is gone, and its changes with it`);
      if (!info.daemon) throw new Error("This board runs without a daemon (agent-fab --no-daemon): look at the diff on the board itself");
      const diff = await client.call<string>("diff", run.id);
      // counted from the patch, whose --stat comes first: run.diff is counted on the side and may be behind
      const size = parseShortstat(diff.split(/^diff --git /m, 1)[0]!.trimEnd().split("\n").at(-1)!);
      if (command.json) json({ run, size, ...(command.stat ? {} : { diff }) });
      else if (command.stat) io.out(diffSize(size));
      else {
        // the patch alone on stdout, for git apply and pagers
        io.err(`${run.title} against ${run.baseBranch ?? "its base branch"}: ${diffSize(size)}`);
        if (diff.trim() !== "") io.out(diff.replace(/\n$/, ""));
      }
      return EXIT.ok;
    }

    if (command.name === "start") {
      const { run, ticket } = await client.startTicket(command.ticket);
      io.err(`Started run ${run.id} for ticket ${ticket.id} (${ticket.title})${command.wait ? "; ^C ends only the waiting" : ""}`);
      let last = run;
      let node: string | undefined;
      const code = command.wait
        ? await watch(client, pollMs, async () => {
            const now = (await client.list()).find((r) => r.id === run.id);
            if (!now) throw new Error(`Run ${run.id} is no longer on the board`);
            last = now;
            if (now.status === "waiting") return waitsForAnswer(now, io);
            if (now.status !== "running") return now.status === "succeeded" ? EXIT.ok : EXIT.failed;
            if (now.node && now.node !== node) io.err(`  ${now.node}`);
            node = now.node ?? node;
          })
        : EXIT.ok;
      if (command.json) json(last);
      else io.out(runLine(last));
      return code;
    }

    const plan = await client.autoPreview(command.feature, command.limits);
    if (command.dryRun && command.json) {
      json(plan);
      return EXIT.ok;
    }
    (command.dryRun ? io.out : io.err)(describePlan(plan).join("\n"));
    if (command.dryRun) return EXIT.ok;
    // no branch for nothing. No failure either, as a job that runs every night has such nights,
    // unless the tickets were named
    if (plan.order.length === 0) {
      io.err("No ticket to run.");
      if (command.json) json(null);
      return plan.only ? EXIT.failed : EXIT.ok;
    }
    let pass: AutoPass = await client.autoStart(command.feature, command.limits);
    io.err(`Started pass ${pass.id}${command.wait ? "; ^C ends only the waiting" : ""}`);
    const told = new Set<string>();
    const code = command.wait
      ? await watch(client, pollMs, async () => {
          // not autoList, which answers [] when it fails
          const now = (await client.request<AutoPass[]>("auto_list")).find((p) => p.id === pass.id);
          if (!now) throw new Error(`Pass ${pass.id} is gone`);
          pass = now;
          for (const t of now.tickets) {
            const line = `  ${t.number} ${t.title}: ${t.result}`;
            if (!told.has(line)) io.err(line);
            told.add(line);
          }
          if (now.status !== "running") {
            // a ticket that was named and did not run (e.g. blocked) is not what was asked for
            const merged = new Set(now.tickets.filter((t) => t.result === "merged").map((t) => t.id));
            return now.status === "finished" && (now.only ?? []).every((id) => merged.has(id)) ? EXIT.ok : EXIT.failed;
          }
          const run = now.current ? (await client.list()).find((r) => r.id === now.current) : undefined;
          return run?.status === "waiting" ? waitsForAnswer(run, io) : undefined;
        })
      : EXIT.ok;
    if (command.json) json(pass);
    else io.out(formatPass(pass).map((l) => l.replace(/^ {2}/, "")).join("\n"));
    return code;
  } finally {
    client.close();
  }
}
