#!/usr/bin/env node
// agent-fab: TUI that runs tickets and workflows (DOT graphs) with the pi coding agent.

import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { ProcessTerminal, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { Backlog } from "../src/board/backlog.ts";
import { type BoardConfig, agentMismatch, chooseAgent, readBoardConfig } from "../src/board/config.ts";
import type { Board } from "../src/board/board.ts";
import { LockError } from "../src/board/lock.ts";
import { BOARD_DIR, RunManager } from "../src/board/manager.ts";
import { PROJECT_STACKS, type ProjectStack, type Prompter, setupRepo } from "../src/board/setup.ts";
import { formatPass, shownPasses } from "../src/board/auto.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { type StartOptions, boardRunning, startDaemonProcess } from "../src/control/start.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { DEFAULT_IDLE_MS, type Daemon, startDaemon } from "../src/daemon.ts";
import { createDemoManager } from "../src/demo.ts";
import { GitError, checkGitVersion, repoRoot } from "../src/exec/git.ts";
import { BoardApp } from "../src/tui/app.ts";
import { VERSION } from "../src/version.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { validateAgents } from "../src/workflow/validate.ts";
import { BUILTIN_AGENTS } from "../src/exec/agents.ts";
import { fabEnv } from "../src/env.ts";
import { CLI_COMMANDS, type CliCommand, parseCli, runCli } from "../src/cli.ts";
import { type Ui, chooseUi, findOpentui, runOpentui } from "../src/opentui.ts";

const HELP = `agent-fab – a board that runs your tickets through workflows with a coding agent (pi, opencode)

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
    --json                         the result as JSON on stdout
    --repo <dir>                   the git repo (default: current directory)

Daemon: it serves the runs on a socket in ~/.agent-fab/boards (AGENT_FAB_SOCKET_DIR), to the
board and to the pi extension and opencode plugin of this package, logs to .board/daemon.log, and
stops after AGENT_FAB_IDLE_MINUTES (default ${DEFAULT_IDLE_MS / 60_000}, 0 = never) without an active
run and without an open board.

Options:
  --pi <command>             pi command (default: pi, or AGENT_FAB_PI)
  --agent <pi|opencode>      agent of nodes without an agent attribute (default: AGENT_FAB_AGENT,
                             then "agent" in the repo's .board/config.json, then pi); opencode
                             runs as opencode acp (command: AGENT_FAB_OPENCODE)
  --worktrees <dir>          directory for the worktrees of new runs, absolute or relative to the
                             repo (default: next to the repo, or AGENT_FAB_WORKTREES)
  --ui <default|opentui>     the board to open (default: AGENT_FAB_UI, then default). opentui is a
                             second, smaller one: tickets, autopilot, live log, answers, coloured
                             diff. It needs the package agent-fab-opentui and the daemon
  --no-daemon                runs live in the board's process and end when it quits (as before
                             0.6; also AGENT_FAB_DAEMON=0). AGENT_FAB_CONTROL=0 implies it and turns
                             the control socket off
  -h, --help                 this help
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

function check(files: string[]): number {
  if (files.length === 0) {
    console.error("Please specify at least one workflow file.");
    return 2;
  }
  let failed = false;
  for (const file of files) {
    const { workflow, diagnostics } = loadWorkflowFile(file);
    // checked against the agents agent-fab brings (a board checks against its own again)
    if (workflow) diagnostics.push(...validateAgents(workflow, BUILTIN_AGENTS));
    const errors = diagnostics.filter((d) => d.level === "error");
    const status = errors.length > 0 ? "✗" : "✓";
    const summary = workflow ? `${workflow.name}, ${workflow.nodes.size} nodes, ${workflow.edges.length} edges` : "unreadable";
    console.log(`${status} ${file} (${summary})`);
    for (const d of diagnostics) console.log(`  ${d.level === "error" ? "error" : "warning"}${d.line ? ` line ${d.line}` : ""}: ${d.message}`);
    if (errors.length > 0) failed = true;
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

/** Serve the board on its control socket; the board works without it, so failures only warn */
async function startControl(manager: RunManager, demo: boolean, backlog: Backlog): Promise<ControlServer | undefined> {
  if (fabEnv("CONTROL") === "0") return undefined;
  try {
    return await startControlServer(manager, { demo, backlog });
  } catch (err) {
    console.error(`Note: control socket not available: ${(err as Error).message}`);
    return undefined;
  }
}

interface TuiSetup {
  board: Board;
  demo: boolean;
  backlog: Backlog;
  /** q, SIGTERM, SIGHUP; returns a message to print once the screen is restored */
  quit: () => Promise<string | void>;
  /** Q: stop the daemon (only for a daemon's board) */
  stop?: () => Promise<string | void>;
  /** Shown when the board opens */
  warning?: string;
}

/** Show the board; returns how to leave it from outside (the daemon went away) */
function startTui(setup: TuiSetup): { exit: (message: string, code: number) => void } {
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  let leaving = false;
  const leave = (message: string | void, code: number) => {
    tui.stop();
    if (message) console.error(message);
    process.exit(code);
  };
  const finish = async (action: () => Promise<string | void>) => {
    if (leaving) return;
    leaving = true;
    try {
      leave(await action(), 0);
    } catch (err) {
      leave(`agent-fab: ${(err as Error).message}`, 1);
    }
  };
  const app = new BoardApp({
    manager: setup.board,
    tui,
    terminal,
    demo: setup.demo,
    backlog: setup.backlog,
    onQuit: () => void finish(setup.quit),
    ...(setup.stop ? { onStop: () => void finish(setup.stop!) } : {}),
  });
  tui.setLayoutRoot(new VStack([{ component: app, basis: 0, grow: 1, minSize: 1 }]));
  tui.setFocus(app);
  if (!setup.demo) app.offerResume();
  if (setup.warning) app.warn(setup.warning);
  setup.board.subscribe(() => tui.requestRender());
  setInterval(() => tui.requestRender(), 200).unref();
  process.on("SIGTERM", () => void finish(setup.quit));
  process.on("SIGHUP", () => void finish(setup.quit));
  tui.start();
  return {
    exit(message, code) {
      if (leaving) return;
      leaving = true;
      leave(message, code);
    },
  };
}

/** The board in this process: its runs end when it quits (demo, --no-daemon) */
async function runLocalTui(manager: RunManager, demo: boolean): Promise<void> {
  // one backlog for the board and the control socket
  const backlog = new Backlog(manager.repo, { noGit: demo });
  const control = await startControl(manager, demo, backlog);
  startTui({
    board: manager,
    demo,
    backlog,
    quit: async () => {
      await manager.shutdown().catch(() => {});
      await control?.close().catch(() => {});
    },
  });
}

/** The demo in the OpenTUI board: this process serves the simulated runs on a socket of their own */
async function runOpentuiDemo(): Promise<number> {
  const found = findOpentui();
  const manager = createDemoManager();
  const path = join(manager.repo, "board.sock");
  const control = await startControlServer(manager, { path, demo: true, backlog: new Backlog(manager.repo, { noGit: true }), daemon: { onShutdown: () => {} } });
  try {
    return await runOpentui(found, path);
  } finally {
    await manager.shutdown().catch(() => {});
    await control.close().catch(() => {});
  }
}

const activeRuns = (board: Board) => board.list().filter((r) => r.status === "running" || r.status === "waiting").length;

/** The board of the repo's daemon: q disconnects, the runs keep going */
function runRemoteTui(board: RemoteBoard, warning?: string): void {
  const ui = startTui({
    board,
    demo: false,
    ...(warning ? { warning } : {}),
    backlog: new Backlog(board.repo),
    quit: async () => {
      const active = activeRuns(board);
      board.close();
      if (active > 0) return `${active} run(s) keep running in the background. agent-fab opens them again; agent-fab stop ends them.`;
    },
    stop: async () => {
      await board.shutdown();
      return "Stopped the agent-fab daemon of this repo.";
    },
  });
  board.onClose(() => ui.exit(`The agent-fab daemon of this repo stopped; see ${join(board.repo, BOARD_DIR, "daemon.log")}.`, 1));
}

const notListening = (err: unknown) => ["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "");

/** Connect to the repo's daemon; start it first if none is running */
async function connectDaemon(repo: string, options: StartOptions): Promise<RemoteBoard> {
  const connect = () => RemoteBoard.connect(socketPath(repo), { version: VERSION });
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
    const info = await client.hello();
    if (info.daemon) return client;
    client.close();
    console.error(`${repo} is open in a agent-fab board without a daemon (pid ${info.pid}); quit it there.`);
    return undefined;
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

async function statusCommand(repo: string): Promise<number> {
  const client = await daemonClient(repo);
  if (!client) return 1;
  try {
    const info = await client.hello();
    const runs = await client.list();
    const since = new Date(info.startedAt).toLocaleString();
    console.log(`agent-fab ${info.version ?? "?"} daemon for ${info.repo}, PID ${info.pid}, since ${since}${info.agent ? `, agent ${info.agent}` : ""}`);
    if (info.version !== VERSION) console.log(`  this agent-fab is ${VERSION}: agent-fab stop, then agent-fab, to run it`);
    if (runs.length === 0) console.log("  no runs");
    for (const r of runs) console.log(`  ${r.id}  ${r.status.padEnd(11)} ${r.title}${r.question ? `  (waits: ${r.question.title})` : ""}`);
    const passes = shownPasses(await client.autoList());
    if (passes.length > 0) console.log("  autopilot:");
    for (const p of passes) for (const line of formatPass(p)) console.log(`  ${line}`);
    return 0;
  } finally {
    client.close();
  }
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
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  let piCommand: string | undefined;
  const envAgent = fabEnv("AGENT") || undefined;
  let flagAgent: string | undefined;
  let ui: Ui;
  let worktreeDir = fabEnv("WORKTREES") || undefined;
  try {
    piCommand = takeOption(args, "--pi") ?? piCommand;
    flagAgent = takeOption(args, "--agent");
    worktreeDir = takeOption(args, "--worktrees") ?? worktreeDir;
    ui = chooseUi(takeOption(args, "--ui"), fabEnv("UI"));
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

  let cli: CliCommand | undefined;
  if ((CLI_COMMANDS as readonly string[]).includes(args[0] ?? "")) {
    try {
      cli = parseCli(args);
    } catch (err) {
      console.error(`${(err as Error).message} (see agent-fab --help)`);
      return 2;
    }
  }

  const noDaemon = args.includes("--no-daemon") || fabEnv("DAEMON") === "0" || fabEnv("CONTROL") === "0";
  const rest = args.filter((a) => a !== "--no-daemon");
  if (rest.includes("--demo")) {
    if (ui === "opentui") return runOpentuiDemo();
    await runLocalTui(createDemoManager(), true);
    return -1;
  }

  const command = ["serve", "stop", "status"].includes(rest[0] ?? "") ? rest.shift() : undefined;
  if (!cli && rest.length > 1) {
    console.error(`Too many arguments: ${rest.join(" ")} (see agent-fab --help)`);
    return 2;
  }
  const repo = await findRepo(cli ? cli.repo : rest[0]);
  if (!repo) return 1;
  // --agent, then AGENT_FAB_AGENT, then the repo's .board/config.json, then pi
  let agent: string | undefined;
  let agentFrom = "default";
  if (command !== "stop" && command !== "status") {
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
        if (noDaemon && !(await boardRunning(repo))) {
          throw new Error(`No agent-fab runs for ${repo}, and none is started: AGENT_FAB_DAEMON or AGENT_FAB_CONTROL is 0`);
        }
        await startDaemonProcess(repo, options);
        return BoardClient.connect(socketPath(repo));
      },
      io: { out: (text) => console.log(text), err: (text) => console.error(text) },
      note: (info) =>
        info.version !== VERSION
          ? `the daemon runs agent-fab ${info.version ?? "(older)"}, this is ${VERSION}: agent-fab stop, once no run is active, makes the next command start the new one`
          : agentMismatch(info.agent, agent ?? "pi", agentFrom),
    });
  }
  if (command === "serve") return serve(repo, options);
  if (command === "stop") return stopCommand(repo);
  if (command === "status") return statusCommand(repo);

  if (ui === "opentui") {
    if (noDaemon) {
      console.error("The OpenTUI board needs the daemon: not with --no-daemon, AGENT_FAB_DAEMON=0 or AGENT_FAB_CONTROL=0");
      return 2;
    }
    // before the daemon starts: nothing is left running when the package is missing
    const found = findOpentui();
    const board = await connectDaemon(repo, options);
    const warning = agentMismatch(board.info.agent, agent ?? "pi", agentFrom);
    board.close();
    return runOpentui(found, socketPath(repo), warning);
  }

  if (!noDaemon) {
    const board = await connectDaemon(repo, options);
    runRemoteTui(board, agentMismatch(board.info.agent, agent ?? "pi", agentFrom));
    return -1;
  }

  const manager = new RunManager({
    repo,
    ...(piCommand ? { piCommand } : {}),
    ...(agent ? { defaultAgent: agent } : {}),
    ...(worktreeDir ? { worktreeDir } : {}),
  });
  try {
    const tookOver = manager.lock();
    if (tookOver) console.error(`Note: took over orphaned lock from PID ${tookOver.pid}.`);
  } catch (err) {
    if (err instanceof LockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  // release the lock on unexpected exit too (crash, process.exit)
  process.on("exit", () => manager.unlock());
  manager.loadPersisted();
  // finished runs: is the base branch ahead of them, would they conflict? (the list shows it)
  void manager.refreshBaseStatus();
  // the models of all workflows, once in the background: the header shows a failure, and runs are
  // refused while it lasts (c checks again)
  void manager.checkAllModels();
  await runLocalTui(manager, false);
  return -1;
}

/** process.exit drops what a pipe has not taken yet (from 64 KB on, e.g. tickets --json) */
const flushed = () => Promise.all([process.stdout, process.stderr].map((s) => new Promise<void>((done) => s.write("", () => done()))));

main().then(
  async (code) => {
    if (code < 0) return;
    await flushed();
    process.exit(code);
  },
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
