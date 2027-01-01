// The board from the shell: agent-fab tickets, start and auto, and what only looks (status, log, diff,
// watch), for scripts, cron and agents without the plugin. A thin client of the repo's daemon, like the
// tools of the pi extension; it starts the daemon when none runs, except for status and watch, which
// show what runs. What was asked for goes to stdout (with --json as JSON), the rest to stderr.
//
// start and auto do not ask: the person typed them, and cron has nobody to ask. What acts on runs and
// passes (merge, discard, answer …) asks in a terminal and needs --yes without one; --dry-run shows the
// question. These are the board tools of the plugins (src/control/board-tools.ts) with another way to
// ask. The agent of a run may use nothing but status (startedByFab): it would steer the board it runs on.

import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type AutoPass, type AutoStartOptions, describePlan, formatPass, shownPasses } from "./board/auto.ts";
import {
  BOARD_TOOL_NAMES, type Confirm, type LabelledBoard, type NewTicket, answerRun, cancelRun, deliverRun, diffSize, discardRun, formatBoardCompact, formatRunLog, formatTicket,
  mergeRun, passAction, resumeRun, returnRun, steerRun, updateRun, withClient, writeTicket,
} from "./control/board-tools.ts";
import { watchBoards } from "./control/board-watch.ts";
import { BoardClient, type FoundBoard, NoAnswerError, type ShellIo, findBoards, notListening } from "./control/client.ts";
import { type BoardInfo, type RunSummary, type TicketSummary, boardLabels, socketPath } from "./control/protocol.ts";
import { shellHint } from "./engine/state.ts";
import { startedByFab } from "./env.ts";
import { splitPatch } from "./exec/git.ts";
import { sanitize } from "./tui/draw.ts";
import { type VersionInfo, CURRENT, formatVersion, versionsCompatible } from "./version.ts";

const RUN_ACTIONS = ["merge", "deliver", "discard", "cancel", "update", "resume", "return"] as const;
const PASS_ACTIONS = ["auto-stop", "auto-resume", "auto-merge", "auto-deliver", "auto-discard"] as const;
const ACTIONS = [...RUN_ACTIONS, "answer", "steer", "new", ...PASS_ACTIONS] as const;

export const CLI_COMMANDS = ["tickets", "start", "auto", "status", "log", "diff", "shell", "files", "watch", ...ACTIONS] as const;

/** Of the JSON of status, watch and what acts: counts up when a field goes or changes its meaning, not when one is added */
export const JSON_FORMAT = 1;

/** Stages log shows as text, unless --stages says otherwise (JSON has them all) */
const LOG_STAGES = 30;

export const EXIT = { ok: 0, failed: 1, usage: 2, question: 3 } as const;

interface Common {
  repo?: string;
  json: boolean;
}

/** Shows the boards that run, of one repo or all of them; starts no daemon */
export type ViewCommand = Common & { name: "status" | "watch"; all: boolean; untilEof?: boolean };

/** Talks to the repo's daemon */
export type DaemonCommand = Common & (
  | { name: "tickets"; feature?: string }
  | { name: "start"; ticket: string; wait: boolean }
  | { name: "auto"; feature: string; limits: AutoStartOptions; wait: boolean; dryRun: boolean }
  | { name: "log"; run: string; stages: number }
  | { name: "diff"; run: string; stat: boolean }
  | { name: "shell"; run: string }
  | { name: "files"; run: string; folder?: string }
  | ActCommand
);

/** Acts on a run, a pass or the backlog, once the person agreed: in the terminal, or with --yes */
type ActCommand = { yes: boolean; dryRun: boolean } & (
  | { name: "discard"; run: string; delivered: boolean }
  | { name: "return"; run: string; notes: string }
  | { name: Exclude<(typeof RUN_ACTIONS)[number], "discard" | "return">; run: string }
  | { name: "answer"; run: string; choice?: string; text?: string; question?: string }
  | { name: "steer"; run: string; text: string; followUp: boolean }
  | { name: "new"; ticket: NewTicket }
  | { name: (typeof PASS_ACTIONS)[number]; pass?: string }
);

export type CliCommand = ViewCommand | DaemonCommand;

export const isView = (command: CliCommand): command is ViewCommand => command.name === "status" || command.name === "watch";

const acts = (command: DaemonCommand): command is Common & ActCommand => (ACTIONS as readonly string[]).includes(command.name);

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Asks the person yes or no; missing where nobody can be asked (no terminal) */
  ask?: (question: string) => Promise<boolean>;
  /** Raw streams of an interactive shell; without stdin, the shell gets an empty input at once */
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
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
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, all: { type: "boolean", default: false }, "until-eof": { type: "boolean", default: false } } });
    // the repo as an argument, as agent-fab, serve and stop take it
    const repos = [...positionals, ...(values.repo !== undefined ? [values.repo] : [])];
    if (repos.length > 1) throw new Error(`${name} takes one repo, got ${repos.join(" ")}`);
    if (values.all && repos.length > 0) throw new Error(`${name} takes a repo or --all, not both`);
    if (values["until-eof"] && name !== "watch") throw new Error("--until-eof is for watch");
    return { name, json: values.json, all: values.all, ...(values["until-eof"] ? { untilEof: true } : {}), ...(repos[0] !== undefined ? { repo: repos[0] } : {}) };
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
  if (name === "shell") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    return { name, ...base(values), run: runId(positionals) };
  }
  if (name === "files") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    const folder = positionals.length > 1 ? { folder: one(positionals.slice(1), "new folder") } : {};
    return { name, ...base(values), run: runId(positionals.slice(0, 1)), ...folder };
  }
  if (name !== "auto") return parseAct(name, rest);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { ...common, wait, "dry-run": { type: "boolean", default: false }, only: { type: "string" }, max: { type: "string" }, hours: { type: "string" } },
  });
  const limits: AutoStartOptions = {};
  if (values.only !== undefined) {
    limits.tickets = list(values.only);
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

const list = (value: string) => value.split(",").map((v) => v.trim()).filter(Boolean);

function parseAct(name: (typeof ACTIONS)[number], args: string[]): CliCommand {
  const own = {
    discard: { delivered: { type: "boolean" } },
    answer: { text: { type: "string" }, question: { type: "string" } },
    steer: { "follow-up": { type: "boolean" } },
    new: { what: { type: "string" }, criterion: { type: "string", multiple: true }, "blocked-by": { type: "string" }, workflow: { type: "string" }, feature: { type: "string" } },
  } as const;
  const common = { repo: { type: "string" }, json: { type: "boolean" }, yes: { type: "boolean", short: "y" }, "dry-run": { type: "boolean" } } as const;
  // strict refuses the options of the other commands
  const parsed = parseArgs({ args, allowPositionals: true, options: { ...common, ...(name in own ? own[name as keyof typeof own] : {}) } });
  const values = parsed.values as Partial<Record<string, string | boolean | string[]>>;
  const text = (key: string) => (typeof values[key] === "string" ? values[key] : undefined);
  const words = parsed.positionals.map((p) => p.trim());
  const take = (least: number, most: number, what: string) => {
    if (words.length < least || words.length > most || words.some((w) => !w)) throw new Error(`${name} takes ${what}${words.length > most ? `, got ${words.join(" ")}` : ""}`);
  };
  if (values.yes && values["dry-run"]) throw new Error(`${name} takes --yes or --dry-run, not both`);
  const repo = text("repo");
  const base = { json: values.json === true, yes: values.yes === true, dryRun: values["dry-run"] === true, ...(repo !== undefined ? { repo } : {}) };
  const run = (words[0] ?? "").replace(/^#/, "");
  switch (name) {
    case "new": {
      take(1, 1, "one title (in quotes)");
      const [what, workflow, feature, blockers] = [text("what"), text("workflow"), text("feature"), text("blocked-by")];
      return {
        ...base, name,
        ticket: {
          title: words[0]!,
          ...(what ? { what } : {}),
          ...(Array.isArray(values.criterion) ? { criteria: values.criterion } : {}),
          ...(blockers ? { blockedBy: list(blockers) } : {}),
          ...(workflow ? { workflow } : {}),
          ...(feature ? { feature } : {}),
        },
      };
    }
    case "answer": {
      take(1, 2, "a run and the option (its key or text)");
      const [note, question] = [text("text"), text("question")];
      if (words.length === 1 && !note?.trim()) throw new Error("answer needs an option, or --text for a question that takes free text");
      return { ...base, name, run, ...(words[1] ? { choice: words[1] } : {}), ...(note ? { text: note } : {}), ...(question ? { question } : {}) };
    }
    case "steer":
      take(2, 2, "a run and the message (in quotes)");
      return { ...base, name, run, text: words[1]!, followUp: values["follow-up"] === true };
    case "auto-stop": case "auto-resume": case "auto-merge": case "auto-deliver": case "auto-discard":
      take(0, 1, "one pass (its id, see agent-fab status)");
      return { ...base, name, ...(words[0] ? { pass: words[0] } : {}) };
    case "discard":
      take(1, 1, "one run (its id, see agent-fab status)");
      return { ...base, name, run, delivered: values.delivered === true };
    case "return":
      take(2, 2, "a run and the notes (in quotes), and the notes must not be empty");
      if (!run) throw new Error("return needs the run (its id, see agent-fab status)");
      if (!words[1]) throw new Error("return needs the notes: what should be better");
      return { ...base, name, run, notes: words[1] };
    default:
      take(1, 1, "one run (its id, see agent-fab status)");
      return { ...base, name, run };
  }
}

/** Commands that are not called like their board tool */
const RENAMED: Record<string, string> = { board_start_ticket: "start", board_create_ticket: "new", board_auto_start: "auto" };

/** The command that does what a board tool does: board_auto_stop is auto-stop */
export const commandOfTool = (tool: string): string => RENAMED[tool] ?? tool.slice("board_".length).replaceAll("_", "-");

/** The texts of the board tools are written for an agent: name the commands instead of the tools */
function forShell(text: string): string {
  return text
    .replace(/\bboard_[a-z_]+/g, (tool) => (BOARD_TOOL_NAMES.includes(tool) ? `agent-fab ${commandOfTool(tool)}` : tool))
    .replace(" Ask the user which one and pass it as pass.", " Name one.");
}

/** Do what command asks for on the board, through the same functions as the plugins' tools */
async function carryOut(command: ActCommand, board: LabelledBoard, confirm: Confirm): Promise<{ text: string; ticket?: TicketSummary }> {
  const simple = { merge: mergeRun, deliver: deliverRun, cancel: cancelRun, update: updateRun, resume: resumeRun };
  switch (command.name) {
    case "new":
      return writeTicket({ ...command.ticket, board }, undefined, confirm);
    case "answer": {
      const { run, choice, text, question } = command;
      return { text: await answerRun({ run, board, ...(choice ? { choice } : {}), ...(text ? { text } : {}), ...(question ? { question } : {}) }, confirm) };
    }
    case "steer":
      return { text: await steerRun({ run: command.run, text: command.text, mode: command.followUp ? "followUp" : "steer", board }, confirm) };
    case "discard":
      return { text: await discardRun({ run: command.run, as: command.delivered ? "delivered" : "discarded", board }, confirm) };
    case "return":
      return { text: await returnRun({ run: command.run, notes: command.notes, board }, confirm) };
    case "auto-stop": case "auto-resume": case "auto-merge": case "auto-deliver": case "auto-discard": {
      const action = command.name.slice("auto-".length) as Parameters<typeof passAction>[0];
      return { text: await passAction(action, { board, ...(command.pass ? { pass: command.pass } : {}) }, confirm) };
    }
    default:
      return { text: await simple[command.name]({ run: command.run, board }, confirm) };
  }
}

/** Ask, then act: nothing happens unless the person agreed, here or with --yes */
async function act(command: Common & ActCommand, board: LabelledBoard, io: CliIo): Promise<number> {
  let question: { title: string; message: string } | undefined;
  let agreed = false;
  const confirm: Confirm = async (title, text) => {
    const message = forShell(text);
    question = { title, message };
    agreed = command.yes || (!command.dryRun && (await io.ask?.(`${message}\n${title}`))) === true;
    return agreed;
  };
  const { text, ticket } = await carryOut(command, board, confirm).catch((err: Error) => {
    throw new Error(forShell(err.message), { cause: err });
  });
  // without a question it was refused before that, e.g. a merge whose base moved
  const result = agreed || !question ? forShell(text) : undefined;
  if (command.json) {
    io.out(JSON.stringify({ format: JSON_FORMAT, done: agreed, ...(question ? { question } : {}), ...(result ? { result } : {}), ...(ticket ? { ticket } : {}) }, null, 2));
  }
  if (agreed) {
    if (!command.json) io.out(result!);
    return EXIT.ok;
  }
  if (!question) {
    io.err(result!);
    return EXIT.failed;
  }
  if (command.dryRun) {
    if (!command.json) io.out(`${question.title}\n${question.message}`);
    return EXIT.ok;
  }
  if (io.ask) {
    io.err("Nothing done.");
    return EXIT.failed;
  }
  io.err(`${question.title}\n${question.message}\nNothing done: there is no terminal to ask in. --yes does it without asking.`);
  return EXIT.usage;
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
  /** Version to compare the daemon with (tests); default this agent-fab */
  localVersion?: VersionInfo;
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
  const local = options.localVersion ?? CURRENT;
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
  if (!command.json) for (const { name, info, runs, autopilot } of boards) {
    const since = new Date(info.startedAt).toLocaleString();
    const version = info.version ? formatVersion(info.version, info.commit) : "?";
    const thisAgent = formatVersion(local.version, local.commit);
    io.out(`agent-fab ${version} ${info.daemon ? "daemon" : "demo board"} for ${info.demo ? name : info.repo}, PID ${info.pid}, since ${since}${info.agent ? `, agent ${info.agent}` : ""}`);
    if (!versionsCompatible(local, info)) io.out(`  this agent-fab is ${thisAgent}: agent-fab stop, then agent-fab, to run it`);
    if (runs.length === 0) io.out("  no runs");
    for (const r of runs) {
      io.out(`  ${r.id}  ${r.status.padEnd(11)} ${r.title}${r.model ? `  ${r.model}` : ""}${r.question ? `  (waits: ${r.question.title})` : ""}`);
      if (r.error && (r.status === "failed" || r.status === "interrupted")) io.out(`     error: ${sanitize(r.error).replaceAll("\n", "\n       ")}`);
    }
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
    const now = boards.boards();
    const text = command.json
      ? JSON.stringify({ format: JSON_FORMAT, boards: now })
      : now.map((b) => formatBoardCompact(b.info, b.name, b.runs)).join("\n") || `No agent-fab runs${command.all ? "" : ` for ${options.repo}`}; waiting for one`;
    if (text !== last) io.out(text);
    last = text;
  };
  const boards = watchBoards(show, { ...(command.all ? {} : { path: socketOf(options) }), ...(options.dir !== undefined ? { dir: options.dir } : {}) });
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

/** How many of the paths that files left out it names */
const MAX_LEFT_OUT = 20;

/** Raw streams for an interactive shell; without them, what the shell writes goes through io.out and io.err */
function shellStreams(io: CliIo): ShellIo {
  const writer = (write: (text: string) => void) =>
    new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        write(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
        done();
      },
    });
  return {
    stdin: io.stdin ?? Readable.from([]),
    stdout: io.stdout ?? writer(io.out),
    stderr: io.stderr ?? writer(io.err),
  };
}

/** Carry out a command on the repo's daemon; returns the exit code */
export async function runCli(
  command: DaemonCommand,
  options: { connect: () => Promise<BoardClient>; io: CliIo; pollMs?: number; note?: (info: BoardInfo) => string | undefined; localVersion?: VersionInfo },
): Promise<number> {
  const { io } = options;
  const pollMs = options.pollMs ?? 2000;
  if (startedByFab()) throw new Error(NOT_FOR_RUNS);
  const client = await options.connect();
  try {
    const info = await client.hello();
    const local = options.localVersion ?? CURRENT;
    if (!versionsCompatible(local, info)) {
      throw new Error(
        `the daemon runs agent-fab ${formatVersion(info.version, info.commit)}, this is ${formatVersion(local.version, local.commit)}: agent-fab stop, once no run is active, makes the next command start the new one`,
      );
    }
    const note = options.note?.(info);
    if (note) io.err(`Note: ${note}`);
    const json = (value: unknown) => io.out(JSON.stringify(value, null, 2));

    if (acts(command)) return await act(command, { path: client.path, info, label: info.repoName }, io);

    if (command.name === "shell") {
      if (io.ask) io.err(shellHint(command.run));
      return (await client.shell(command.run, shellStreams(io))).code ?? 1;
    }

    if (command.name === "files") {
      const { folder, leftOut } = await client.files(command.run, command.folder && resolve(command.folder));
      if (command.json) json({ format: JSON_FORMAT, run: command.run, folder, leftOut });
      else io.out(folder);
      if (leftOut.length > 0) {
        const names = leftOut.slice(0, MAX_LEFT_OUT).map((path) => sanitize(path).replaceAll("\n", " "));
        io.err(`Left out, because they lead out of the folder or cannot be written here: ${names.join(", ")}${leftOut.length > names.length ? ` and ${leftOut.length - names.length} more` : ""}`);
      }
      return EXIT.ok;
    }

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
      if (info.demo) throw new Error("The demo board has no git: look at the diff on the board itself");
      // counted from the diff itself: run.diff is counted on the side and may be behind
      const { size, patch } = splitPatch(await client.call<string>("diff", run.id, !command.stat));
      if (command.json) json({ run, size, ...(command.stat ? {} : { diff: patch }) });
      else if (command.stat) io.out(diffSize(size));
      else {
        // the patch alone on stdout, for git apply and pagers
        io.err(`${run.title} against ${run.baseBranch ?? "its base branch"}: ${diffSize(size)}`);
        if (patch) io.out(patch.replace(/\n$/, ""));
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
