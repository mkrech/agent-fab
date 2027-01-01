#!/usr/bin/env node
// agent-fab: TUI that runs tickets and workflows (DOT graphs) with the pi coding agent.

import { mkdtempSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Backlog } from "../src/board/backlog.ts";
import { type BoardConfig, agentMismatch, chooseAgent, readBoardConfig } from "../src/board/config.ts";
import { LockError } from "../src/board/lock.ts";
import { BOARD_DIR, legacyWorkflowFiles, RunManager } from "../src/board/manager.ts";
import { PROJECT_STACKS, type ProjectStack, type Prompter, setupRepo } from "../src/board/setup.ts";
import { BoardClient, notListening } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { type StartOptions, startDaemonProcess } from "../src/control/start.ts";
import { toolCall } from "../src/control/tool-call.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { DEFAULT_IDLE_MS, type Daemon, startDaemon } from "../src/daemon.ts";
import { createDemoManager } from "../src/demo.ts";
import { GitError, checkGitVersion, repoRoot } from "../src/exec/git.ts";
import { runSandbox } from "../src/exec/openshell.ts";
import { runUi } from "../src/ui-process.ts";
import { CURRENT, formatVersion } from "../src/version.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { validateAgents } from "../src/workflow/validate.ts";
import { BUILTIN_AGENTS } from "../src/exec/agents.ts";
import { fabEnv } from "../src/env.ts";
import { CLI_COMMANDS, type CliCommand, type CliIo, isView, parseCli, runCli, runView } from "../src/cli.ts";

const HELP = `agent-fab – a board that runs your tickets through workflows with a coding agent (pi, opencode, claude)

Usage:
  agent-fab [repo]         open the board for a git repo (default: current directory). The runs
                           live in the repo's daemon, which starts on demand: q only closes the
                           board and the runs keep going; Q on the board stops the daemon
  agent-fab --demo         board with a backlog and simulated runs (no pi, no tokens)
  agent-fab serve [repo]   run the repo's daemon in the foreground (log on stderr)
  agent-fab stop [repo]    stop the repo's daemon: active runs are saved as interrupted
  agent-fab status [repo]  is a daemon running for the repo, and which runs does it have
  agent-fab check <file…>  validate workflow files
  agent-fab init [dir]     set up a repo step by step: create it if needed (git init, first
                           commit), copy the example workflows to .board/workflows/, create
                           .board/check.sh, ask for the agent (.board/config.json), show
                           check.sh and commit .board/
    -y, --yes              take every default without asking
    --node, --python, --plain
                           project skeleton when init creates a new repo (default: asks, plain)

From the shell, for scripts and cron (the daemon starts on demand):
  agent-fab tickets [feature]      the open tickets
  agent-fab start <ticket>         start a ticket's run, e.g. calc/03
  agent-fab auto <feature>         start the autopilot over a feature's ready tickets
    --only <03,05>                 auto: only these tickets
    --max <n>, --hours <n>         auto: end after n tickets (default 10), after n hours (default 8)
    --dry-run                      auto: show what it would run, start nothing
    --wait                         start, auto: until it has ended; exit code 0 succeeded, 1 failed
                                   or stopped, 3 a run waits for an answer
  agent-fab log <run>              a run's stages, last agent response and command output
    --stages <n>                   log: only the last n stages (default 30)
  agent-fab diff <run>             a run's changes against its base branch
    --stat                         diff: only their size
  agent-fab shell <run>            a shell in the run's box, in the folder of the run, also while its
                                   agent works and after it ended; a closed box is opened for it and
                                   closed again afterwards
  agent-fab files <run> [folder]   the run's current files, also what is not committed, into a new
                                   folder on the host (default: <repo>-files-<run> next to the repo),
                                   without .git and without what git ignores
  agent-fab watch                  the runs now and after every change, until ^C (starts no daemon)
    --all                          status, watch: every board on this machine
    --until-eof                    watch: end with its stdin, too (for a program that starts it)
    --json                         the result as JSON on stdout (also status); watch: one line per
                                   change
    --repo <dir>                   the git repo (default: current directory)

Act on runs from the shell. Each asks first; without a terminal it needs --yes:
  agent-fab merge|discard|cancel <run>
                                   as m, d and x on the board (discard --delivered: its PR was merged)
  agent-fab update|resume|deliver <run>
                                   as u, r and p on the board
  agent-fab return <run> <notes>   send a finished run back with what should be better, as R on
                                   the board (notes in quotes, several lines allowed)
  agent-fab answer <run> <option>  answer its question (--text <note>; --question <id>: only this one)
  agent-fab steer <run> <message>  tell its agent something (--follow-up: after its current turn)
  agent-fab new <title>            add a ticket (--feature, --what, --criterion (repeatable),
                                   --blocked-by <02,03>, --workflow)
  agent-fab auto-stop|auto-resume|auto-merge|auto-deliver|auto-discard [pass]
                                   act on an autopilot pass (default: the only one it applies to)
    -y, --yes                      do it without asking
    --dry-run                      show the question, do nothing
    --json, --repo <dir>           as above

Daemon: it serves the runs on a socket in ~/.agent-fab/boards (AGENT_FAB_SOCKET_DIR), to the
board and to the pi extension and opencode plugin of this package, logs to .board/daemon.log, and
stops after AGENT_FAB_IDLE_MINUTES (default ${DEFAULT_IDLE_MS / 60_000}, 0 = never) without an active
run and without an open board.

Sandbox (OpenShell on macOS; no repo or daemon needed):
  agent-fab sandbox setup   check the programs, create the Colima profile and agent-fab's own
                           gateway (in $XDG_STATE_HOME/agent-fab/openshell), start them and try
                           one small sandbox; what exists is left alone
  agent-fab sandbox status  list every check with ✓ or ✗ and what to do
  agent-fab sandbox stop    stop the gateway and the Colima profile
  agent-fab sandbox remove  delete both with all their data, after asking (--yes: without asking)

Options:
  --pi <command>             pi command (default: pi, or AGENT_FAB_PI)
  --agent <pi|opencode|claude>
                             agent of nodes without an agent attribute (default: AGENT_FAB_AGENT,
                             then "agent" in the repo's .board/config.json, then pi); opencode
                             runs as opencode acp (command: AGENT_FAB_OPENCODE), claude as
                             claude-agent-acp (command: AGENT_FAB_CLAUDE)
  --worktrees <dir>          directory for the worktrees of new runs, absolute or relative to the
                             repo (default: next to the repo, or AGENT_FAB_WORKTREES)
  -v, --version              the version agent-fab is (no repo or daemon needed)
  -h, --help                 this help

AGENT_FAB_MOUSE=0 leaves the mouse to the terminal.
`;

/**
 * Remove every `--name value` / `--name=value` from args and return the last value (later
 * occurrences win, as usual for CLI options). Values must not start with "-".
 */
function takeOption(args: string[], name: string): string | undefined {
  let result: string | undefined;
  for (;;) {
    const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i === -1) return result;
    const arg = args[i]!;
    const inline = arg.startsWith(`${name}=`);
    const value = inline ? arg.slice(name.length + 1) : args[i + 1];
    if (!value || value.startsWith("-")) throw new Error(`${name} needs a value`);
    args.splice(i, inline ? 1 : 2);
    result = value;
  }
}

/** The .board directory of a workflow file under .board/workflows/, if it is there */
function boardDirOf(file: string): string | undefined {
  let dir = dirname(resolve(file));
  for (;;) {
    if (basename(dir) === "workflows" && basename(dirname(dir)) === BOARD_DIR) return dirname(dir);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function check(files: string[]): number {
  if (files.length === 0) {
    console.error("Please specify at least one workflow file.");
    return 2;
  }
  let failed = false;
  const checked = new Set<string>();
  const checkOne = (file: string) => {
    checked.add(resolve(file));
    const { workflow, diagnostics } = loadWorkflowFile(file);
    // checked against the agents agent-fab brings (a board checks against its own again)
    if (workflow) diagnostics.push(...validateAgents(workflow, BUILTIN_AGENTS));
    const errors = diagnostics.filter((d) => d.level === "error");
    const status = errors.length > 0 ? "✗" : "✓";
    const summary = workflow ? `${workflow.name}, ${workflow.nodes.size} nodes, ${workflow.edges.length} edges` : "unreadable";
    console.log(`${status} ${file} (${summary})`);
    for (const d of diagnostics) console.log(`  ${d.level === "error" ? "error" : "warning"}${d.line ? ` line ${d.line}` : ""}: ${d.message}`);
    if (errors.length > 0) failed = true;
  };
  for (const file of files) checkOne(file);
  // a repo set up before .dot still has .fabro files in .board/workflows/ or its lib/: name them too
  for (const boardDir of new Set(files.map(boardDirOf).filter((dir): dir is string => dir !== undefined))) {
    for (const file of legacyWorkflowFiles(boardDir)) if (!checked.has(resolve(file))) checkOne(file);
  }
  return failed ? 1 : 0;
}

/** Questions on the terminal; an empty answer takes the default */
function terminalPrompter(): Prompter {
  const ask = async (question: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    async confirm(question, defaultYes) {
      for (;;) {
        const answer = (await ask(`  ? ${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
        if (answer === "") return defaultYes;
        if (["y", "yes", "j", "ja"].includes(answer)) return true;
        if (["n", "no", "nein"].includes(answer)) return false;
      }
    },
    async choose(question, options, defaultOption) {
      for (;;) {
        const list = options.map((o, i) => `${i + 1}) ${o}${o === defaultOption ? " (default)" : ""}`).join("  ");
        const answer = await ask(`  ? ${question}\n    ${list}: `);
        if (answer === "") return defaultOption;
        const byNumber = options[Number(answer) - 1];
        if (byNumber) return byNumber;
        const byName = options.find((o) => o === answer.toLowerCase());
        if (byName) return byName;
      }
    },
  };
}

/** Yes or no on stderr, so stdout stays the result; anything but a yes is a no, ^C and ^D too */
async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const closed = new Promise<string>((done) => rl.once("close", () => done("")));
    const answer = await Promise.race([rl.question(`${question} [y/N] `), closed]);
    return ["y", "yes", "j", "ja"].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

async function init(args: string[], agent: string | undefined): Promise<number> {
  let dir: string | undefined;
  let stack: ProjectStack | undefined;
  let yes = false;
  for (const arg of args) {
    if (arg === "-y" || arg === "--yes") yes = true;
    else if (arg.startsWith("--") && PROJECT_STACKS.includes(arg.slice(2) as ProjectStack)) stack = arg.slice(2) as ProjectStack;
    else if (arg.startsWith("-")) {
      console.error(`Unknown option for init: ${arg} (see agent-fab --help)`);
      return 2;
    } else if (dir === undefined) dir = arg;
    else {
      console.error(`init takes one directory, got ${dir} and ${arg}`);
      return 2;
    }
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return setupRepo({ dir: dir ?? process.cwd(), stack, yes, interactive, prompt: terminalPrompter(), ...(agent ? { agent } : {}) });
}

/** AGENT_FAB_MOUSE=0 leaves the mouse to the terminal */
const MOUSE = fabEnv("MOUSE") !== "0";

/** The variable that still switches off the daemon or the control socket, if one does */
function removedEnv(suffix: "DAEMON" | "CONTROL"): string | undefined {
  return process.env[`AGENT_FAB_${suffix}`] === "0" ? `AGENT_FAB_${suffix}` : undefined;
}

/** The variables of the removed mode without a daemon have no effect any more: say so once */
function warnRemovedEnv(): void {
  const removed = [removedEnv("DAEMON"), removedEnv("CONTROL")].filter((name): name is string => name !== undefined);
  if (removed.length === 0) return;
  console.error(`Note: ${removed.join(" and ")} ${removed.length === 1 ? "no longer has" : "no longer have"} an effect: agent-fab starts the daemon by itself.`);
}

/** Variables from pi-fab times: say once at the start what to use instead, on stderr */
function warnOldEnv(): void {
  const old = Object.keys(process.env).filter((key) => key === "PI_FAB" || key.startsWith("PI_FAB_")).sort();
  if (old.length === 0) return;
  const renamed: string[] = [];
  const gone: string[] = [];
  for (const key of old) {
    const suffix = key.slice("PI_FAB".length).replace(/^_/, "");
    if (suffix === "DAEMON" || suffix === "CONTROL") gone.push(key);
    else renamed.push(`${key} is now ${suffix ? `AGENT_FAB_${suffix}` : "AGENT_FAB"}`);
  }
  const notes: string[] = [];
  if (renamed.length > 0) notes.push(renamed.join("; "));
  if (gone.length > 0) {
    notes.push(`${gone.join(" and ")} ${gone.length === 1 ? "is no longer read and has" : "are no longer read and have"} no new name (no replacement): agent-fab starts the daemon by itself`);
  }
  console.error(`Note: ${notes.join(". ")}.`);
}

/** Serve the demo board's public control socket; failures only warn */
async function startControl(manager: RunManager, backlog: Backlog): Promise<ControlServer | undefined> {
  try {
    return await startControlServer(manager, { demo: true, backlog });
  } catch (err) {
    console.error(`Note: control socket not available: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * The demo board: runs live in this process and end with it. The board is a process of its own, so
 * it gets a private socket nobody else knows; the demo's public socket (startControl) is for plugins.
 */
async function runLocalBoard(): Promise<number> {
  const manager = createDemoManager();
  // one backlog for both sockets
  const backlog = new Backlog(manager.repo, { noGit: true });
  const dir = mkdtempSync(join(tmpdir(), "agent-fab-ui-"));
  const path = join(dir, "s");
  let control: Awaited<ReturnType<typeof startControl>>;
  let own: Awaited<ReturnType<typeof startControlServer>> | undefined;
  try {
    control = await startControl(manager, backlog);
    own = await startControlServer(manager, { path, demo: true, backlog, daemon: { onShutdown: () => {} } });
    return await runUi({ socket: path, daemon: false, demo: true, mouse: MOUSE });
  } finally {
    await manager.shutdown().catch(() => {});
    await control?.close().catch(() => {});
    await own?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Connect to the repo's daemon; start it first if none is running */
async function connectDaemon(repo: string, options: StartOptions): Promise<RemoteBoard> {
  const connect = () => RemoteBoard.connect(socketPath(repo), { version: CURRENT });
  try {
    return await connect();
  } catch (err) {
    if (!notListening(err)) throw err;
  }
  await startDaemonProcess(repo, options);
  return connect();
}

/** agent-fab serve: the daemon in the foreground, until stop, SIGTERM, ^C or idle */
async function serve(repo: string, options: { piCommand?: string; agent?: string; worktreeDir?: string }): Promise<number> {
  const idle = fabEnv("IDLE_MINUTES");
  const idleMs = idle !== undefined && idle !== "" && Number.isFinite(Number(idle)) ? Number(idle) * 60_000 : DEFAULT_IDLE_MS;
  let daemon: Daemon;
  try {
    daemon = await startDaemon({ repo, ...options, idleMs });
  } catch (err) {
    if (err instanceof LockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  if (daemon.tookOver) console.error(`Note: took over orphaned lock from PID ${daemon.tookOver.pid}.`);
  // a crash too must not leave the lock behind
  process.on("exit", () => daemon.manager.unlock());
  process.on("SIGTERM", () => void daemon.stop("SIGTERM"));
  process.on("SIGINT", () => void daemon.stop("SIGINT"));
  // a closed terminal must not end the runs: that is what the daemon is for
  process.on("SIGHUP", () => {});
  await daemon.stopped;
  return 0;
}

/** A connection to the repo's daemon, or undefined (after saying so) when none runs */
async function daemonClient(repo: string): Promise<BoardClient | undefined> {
  try {
    const client = await BoardClient.connect(socketPath(repo));
    await client.hello();
    return client;
  } catch (err) {
    if (!notListening(err)) throw err;
    console.error(`No agent-fab daemon runs for ${repo}.`);
    return undefined;
  }
}

async function stopCommand(repo: string): Promise<number> {
  const client = await daemonClient(repo);
  if (!client) return 1;
  const closed = new Promise<void>((resolve) => client.onClose(resolve));
  await client.request("shutdown");
  await closed;
  console.error(`Stopped the agent-fab daemon for ${repo}.`);
  return 0;
}

/** The repo for a path argument, or undefined after saying why not */
async function findRepo(arg: string | undefined): Promise<string | undefined> {
  try {
    await checkGitVersion();
  } catch (err) {
    if (err instanceof GitError) {
      console.error(err.message);
      return undefined;
    }
    throw err;
  }
  try {
    return await repoRoot(resolve(arg ?? process.cwd()));
  } catch {
    console.error(`Not a git repo: ${resolve(arg ?? process.cwd())}\nTip: agent-fab init sets one up, or try agent-fab --demo`);
    return undefined;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  warnRemovedEnv();
  warnOldEnv();
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  if (args.includes("--version") || args.includes("-v")) {
    console.log(formatVersion(CURRENT.version, CURRENT.commit));
    return 0;
  }
  if (args.includes("--no-daemon")) {
    console.error("The --no-daemon mode was removed: agent-fab starts the daemon by itself. Use agent-fab (or agent-fab --demo for the demo).");
    return 2;
  }
  if (args[0] === "tool") {
    const { output, code } = await toolCall(args.slice(1), await text(process.stdin));
    console.log(output);
    return code;
  }
  let piCommand: string | undefined;
  const envAgent = fabEnv("AGENT") || undefined;
  let flagAgent: string | undefined;
  let worktreeDir = fabEnv("WORKTREES") || undefined;
  try {
    piCommand = takeOption(args, "--pi") ?? piCommand;
    flagAgent = takeOption(args, "--agent");
    worktreeDir = takeOption(args, "--worktrees") ?? worktreeDir;
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const unknownAgent = (agent: string | undefined, from: string) => {
    if (!agent || BUILTIN_AGENTS.some((a) => a.id === agent)) return false;
    console.error(`Unknown agent "${agent}" from ${from} (available: ${BUILTIN_AGENTS.map((a) => a.id).join(", ")})`);
    return true;
  };
  if (unknownAgent(flagAgent, "--agent") || unknownAgent(envAgent, "AGENT_FAB_AGENT")) return 2;
  if (args[0] === "check") return check(args.slice(1));
  if (args[0] === "init") return init(args.slice(1), flagAgent ?? envAgent);
  const io: CliIo = {
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    ...(process.stdin.isTTY && process.stderr.isTTY ? { ask: askYesNo } : {}),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  };
  if (args[0] === "sandbox") return runSandbox(args.slice(1), io);

  let cli: CliCommand | undefined;
  if ((CLI_COMMANDS as readonly string[]).includes(args[0] ?? "")) {
    try {
      cli = parseCli(args);
    } catch (err) {
      console.error(`${(err as Error).message} (see agent-fab --help)`);
      return 2;
    }
  }

  const rest = args;
  if (rest.includes("--demo")) {
    return runLocalBoard();
  }

  if (cli && isView(cli)) {
    const repo = cli.all ? undefined : await findRepo(cli.repo);
    if (!cli.all && !repo) return 1;
    // watch ends when nobody reads it any more; console.log itself ignores that
    const readerGone = new AbortController();
    process.stdout.on("error", () => readerGone.abort());
    if (cli.untilEof) {
      for (const end of ["end", "close", "error"]) process.stdin.once(end, () => readerGone.abort());
      process.stdin.resume();
    }
    return runView(cli, { io, signal: readerGone.signal, ...(repo ? { repo } : {}) });
  }

  const command = ["serve", "stop"].includes(rest[0] ?? "") ? rest.shift() : undefined;
  if (!cli && rest.length > 1) {
    console.error(`Too many arguments: ${rest.join(" ")} (see agent-fab --help)`);
    return 2;
  }
  const repo = await findRepo(cli ? cli.repo : rest[0]);
  if (!repo) return 1;
  // --agent, then AGENT_FAB_AGENT, then the repo's .board/config.json, then pi
  let agent: string | undefined;
  let agentFrom = "default";
  if (command !== "stop") {
    let config: BoardConfig;
    try {
      config = readBoardConfig(repo);
    } catch (err) {
      console.error((err as Error).message);
      return 2;
    }
    const chosen = chooseAgent(flagAgent, envAgent, config);
    if (unknownAgent(chosen.agent, chosen.from)) return 2;
    agent = chosen.agent;
    agentFrom = chosen.from;
  }
  const options = { ...(piCommand ? { piCommand } : {}), ...(agent ? { agent } : {}), ...(worktreeDir ? { worktreeDir } : {}) };
  if (cli) {
    return runCli(cli, {
      connect: async () => {
        await startDaemonProcess(repo, options);
        return BoardClient.connect(socketPath(repo));
      },
      io,
      note: (info) => agentMismatch(info.agent, agent ?? "pi", agentFrom),
    });
  }
  if (command === "serve") return serve(repo, options);
  if (command === "stop") return stopCommand(repo);

  const board = await connectDaemon(repo, options);
  const warning = agentMismatch(board.info.agent, agent ?? "pi", agentFrom);
  board.close();
  return runUi({ socket: socketPath(repo), daemon: true, demo: false, mouse: MOUSE, ...(warning ? { warning } : {}) });
}

/** process.exit drops what a pipe has not taken yet (from 64 KB on, e.g. tickets --json) */
const flushed = () => Promise.all([process.stdout, process.stderr].map((s) => new Promise<void>((done) => s.write("", () => done()))));

main().then(
  async (code) => {
    await flushed();
    process.exit(code);
  },
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
