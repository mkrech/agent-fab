// agent-fab for a coding agent's plugin: the board tools, the state of the boards for a status line, and
// what to ask about before a shell command of the model runs. All of it goes through the agent-fab
// command, so a plugin needs nothing else of agent-fab, whatever that is written in: nothing here
// imports from src/ (test/plugin-imports.test.ts).

import { spawn } from "node:child_process";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** The command of the package this plugin belongs to */
const BIN = fileURLToPath(new URL("../bin/agent-fab.js", import.meta.url));

/** The JSON that is understood here: of agent-fab tool, and of agent-fab watch. Each counts on its own */
const TOOL_FORMAT = 1;
const WATCH_FORMAT = 1;

/** An agent of a run was started by agent-fab: it must not control the board it runs on */
export const startedByFab = (): boolean => process.env.AGENT_FAB === "1";

/** agent-fab as a process, on this Node unless the coding agent is a program with a runtime of its own */
function agentFab(args: string[], signal?: AbortSignal) {
  const node = basename(process.execPath).startsWith("node") ? process.execPath : "node";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "PI_FAB" && !key.startsWith("PI_FAB_")));
  const child = spawn(node, [BIN, ...args], { windowsHide: true, env, ...(signal ? { signal } : {}) });
  // a command that ended early does not read its input; its exit says why
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  return child;
}

// ---------------------------------------------------------------- The board tools

interface Question {
  title: string;
  message: string;
  /** Tells agent-fab which question it was when the text alone does not; goes back to it as it came */
  about?: string;
}

type Output = { format: number; notes?: string[]; result?: string; question?: Question; declined?: string; error?: string };

export interface ToolContext {
  /** Where the agent runs: the daemon of its repo is started when needed */
  cwd?: string;
  /** Asks the person; undefined when nobody can be asked, and what needs a yes is then refused */
  ask?: ((title: string, message: string) => Promise<boolean>) | undefined;
  /** Tells the person, e.g. that the daemon was started */
  notify?: ((message: string) => void) | undefined;
  signal?: AbortSignal | undefined;
}

function toolOnce(name: string, input: object, signal: AbortSignal | undefined): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = agentFab(["tool", name], signal);
    let out = "";
    let err = "";
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.on("data", (text: string) => (err += text));
    child.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT" ? new Error("agent-fab needs Node, and there is no node on the PATH of this program") : error));
    child.once("close", (code) => {
      let output: Output | undefined;
      try {
        output = JSON.parse(out) as Output;
      } catch {
        // no JSON: it did not get as far, e.g. the Node is too old
      }
      if (!output) reject(new Error(err.trim() || out.trim() || `agent-fab ended with code ${code}`));
      else if (output.format !== TOOL_FORMAT) reject(new Error(`agent-fab speaks format ${output.format}, this plugin ${TOOL_FORMAT}: update agent-fab and the plugin together`));
      else resolve(output);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Run a board tool (board-tools.ts) and return its text for the model. What changes something is asked
 * about first; if it is another question by the time of the yes, that one is asked too.
 */
export async function callTool(name: string, params: object, context: ToolContext = {}): Promise<string> {
  const { cwd, ask, notify, signal } = context;
  const notes: string[] = [];
  let agreed: Question | undefined;
  for (;;) {
    // once the person agreed it is carried through: half done, nobody would know how far it got
    const out = await toolOnce(name, { params, canAsk: ask !== undefined, ...(cwd ? { cwd } : {}), ...(agreed ? { agreed } : {}) }, agreed ? undefined : signal);
    for (const note of out.notes ?? []) {
      notify?.(note);
      notes.push(note);
    }
    if (out.error !== undefined) throw new Error(out.error);
    // the result of the call after the yes does not know what the one before it did
    if (out.question === undefined || !ask) return [out.result ?? "", ...(agreed ? notes.map((note) => `(${note})`) : [])].join("\n");
    if (!(await ask(out.question.title, out.question.message))) return out.declined ?? "The user declined.";
    agreed = out.question;
  }
}

/** The boards and their runs as a person reads them, a line per run; with board only that one */
export const overview = (context: ToolContext, board?: string): Promise<string> => callTool("board_status", { compact: true, ...(board ? { board } : {}) }, context);

/** Send the answer the person gave to this question; refused when the run waits with a newer one by now */
export function answerQuestion({ board, run }: WaitingRun, answer: { choice: string } | { text: string }): Promise<string> {
  return callTool("board_answer", { run: run.id, board, question: run.question.id, ...answer }, { ask: async () => true });
}

// ---------------------------------------------------------------- The state of the boards

/** What a status line shows */
export interface BoardSummary {
  /** The board's name when one runs, else "<n> boards" */
  where: string;
  running: number;
  waiting: number;
}

interface OpenQuestion {
  id: string;
  title: string;
  message?: string;
  options: { key?: string; text: string }[];
  /** Free text is an answer, too */
  freeform: boolean;
}

interface WatchedRun {
  id: string;
  title: string;
  status: string;
  question?: OpenQuestion;
}

/** A run whose question waits for an answer, with the name of its board */
export interface WaitingRun {
  board: string;
  run: WatchedRun & { question: OpenQuestion };
}

const asking = (r: WatchedRun): r is WaitingRun["run"] => r.question !== undefined;

export interface WatchHandlers {
  /** The boards or their runs changed; undefined while no board runs */
  onChange(summary: BoardSummary | undefined): void;
  /** New questions on a board, as one line for the person */
  onQuestions(notice: string): void;
}

/** A watch that ended by itself (killed, or no Node for it) is started again after this long */
const RESTART_MS = 30_000;

export interface BoardWatch {
  /** The runs that wait for an answer now, on all boards */
  waiting(): WaitingRun[];
  stop(): void;
}

/** Follow every running board on this machine until stop() */
export function watchBoards(handlers: WatchHandlers): BoardWatch {
  /** Questions already announced (by question id) */
  const announced = new Set<string>();
  let child: ReturnType<typeof agentFab> | undefined;
  let again: NodeJS.Timeout | undefined;
  let stopped = false;
  let waiting: WaitingRun[] = [];

  const onLine = (line: string) => {
    let now: { format: number; boards: { name: string; runs: WatchedRun[] }[] };
    try {
      now = JSON.parse(line);
    } catch {
      return;
    }
    if (stopped || now.format !== WATCH_FORMAT) return;
    waiting = now.boards.flatMap(({ name, runs }) => runs.filter(asking).map((run) => ({ board: name, run })));
    for (const { name, runs } of now.boards) {
      const fresh = runs.filter(asking).filter((r) => !announced.has(r.question.id));
      for (const r of fresh) announced.add(r.question.id);
      if (fresh.length === 1) handlers.onQuestions(`agent-fab ${name} #${fresh[0]!.id} waits: ${fresh[0]!.question.title} (${fresh[0]!.title})`);
      else if (fresh.length > 1) handlers.onQuestions(`agent-fab ${name}: ${fresh.length} questions wait: ${fresh.map((r) => `#${r.id} ${r.question.title} (${r.title})`).join("; ")}`);
    }
    const runs = now.boards.flatMap((b) => b.runs);
    handlers.onChange(
      now.boards.length === 0
        ? undefined
        : {
            where: now.boards.length === 1 ? now.boards[0]!.name : `${now.boards.length} boards`,
            running: runs.filter((r) => r.status === "running").length,
            waiting: runs.filter((r) => r.status === "waiting").length,
          },
    );
  };

  const start = () => {
    // it ends with its input, so it does not outlive a coding agent that crashed
    child = agentFab(["watch", "--all", "--json", "--until-eof"]);
    child.unref();
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", onLine);
    let ended = false;
    const onEnd = () => {
      if (stopped || ended) return;
      ended = true;
      waiting = [];
      handlers.onChange(undefined);
      again = setTimeout(start, RESTART_MS).unref();
    };
    child.once("error", onEnd);
    child.once("close", onEnd);
  };
  start();

  return {
    waiting: () => waiting,
    stop() {
      stopped = true;
      clearTimeout(again);
      child?.stdin.end();
      child?.kill();
    },
  };
}

// ---------------------------------------------------------------- Shell commands of the model

/** What starts, stops or changes something without --yes */
const UNASKED = new Set(["start", "auto", "stop", "tool"]);
const WITH_VALUE = new Set(["--pi", "--agent", "--worktrees"]);

/** Text in quotes (\"…\" is one within "…"), or an escaped character */
const QUOTED = String.raw`\\"[^]*?\\"|"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]`;
const WORD = new RegExp(`(?:${QUOTED}|[^\\s"'\\\\])+`, "g");
/** 2>/dev/null, >> log, 2>&1, &> log: may stand anywhere in a command, also before its first word */
const REDIRECT = new RegExp(`(?:(?<!\\S)\\d+|&)?[<>]+[&|]?\\s*${WORD.source}`, "g");
/**
 * agent-fab with its arguments: up to what ends a command outside of quotes. They are only looked at, not
 * taken, so a call that a wrongly read quote seems to contain is found as well.
 */
const CALL = new RegExp(
  String.raw`(?<![\w.-])agent-fab(?:@[\w.^~-]+|\.[jt]s)?["']?(?=[ \t<>])(?=((?:${QUOTED}|&>|[<>]&|[^"'\\\n;&|${"`"})])*))`,
  "g",
);

/**
 * Whether a shell command of the model calls agent-fab to change something without anybody being
 * asked: the board tools ask, and the shell is no way around that. What needs --yes and comes without it
 * does nothing in a shell that has no terminal, and says so. This reads the text of the command only,
 * so a script that calls agent-fab is not seen: it keeps a model on the right path, it does not lock
 * one in.
 */
export function actsUnasked(command: string): boolean {
  for (const [, args] of command.replace(/\\\r?\n/g, " ").matchAll(CALL)) {
    // also inside quotes: where a quote ends is a guess when the whole call is in one (sh -c '…')
    if (looseWords(args!).some((w) => w === "--yes" || w === "-y")) return true;
    const plain = args!.replace(REDIRECT, " ");
    if (namesUnasked(looseWords(plain)) || namesUnasked((plain.match(WORD) ?? []).map((w) => w.replace(/["'\\]/g, "")))) return true;
  }
  return false;
}

const looseWords = (text: string): string[] => text.split(/[\s"'\\;&|<>()`]+/).filter(Boolean);

/** Whether the command in these arguments is one that acts without asking */
function namesUnasked(words: string[]): boolean {
  const name = words.find((w, i) => !w.startsWith("-") && !WITH_VALUE.has(words[i - 1] ?? ""));
  return name !== undefined && UNASKED.has(name) && !(name === "auto" && words.includes("--dry-run"));
}
