// The board's process: OpenTUI on Node's FFI (src/ui-process.ts starts it so), and it gets everything from the process
// that has the runs (the repo's daemon, or agent-fab itself for --demo) through its control socket.
// bin/agent-fab.ts starts it (src/ui-process.ts).

import { createCliRenderer } from "@opentui/core";
import { openSync } from "node:fs";
import { join } from "node:path";
import { ReadStream } from "node:tty";
import { Backlog } from "../board/backlog.ts";
import { BOARD_DIR } from "../board/manager.ts";
import { RemoteBoard } from "../control/remote-board.ts";
import { shellHint } from "../engine/state.ts";
import type { UiSetup } from "../ui-process.ts";
import { CURRENT } from "../version.ts";
import { mountScreen } from "./screen.ts";

const setup = JSON.parse(process.argv[2] ?? "{}") as Partial<UiSetup>;
if (!setup.socket) {
  console.error("This is the board's own process: start it with agent-fab");
  process.exit(2);
}

// the autopilot lives in a daemon: the demo board has none
const remote = await RemoteBoard.connect(setup.socket, { version: CURRENT, autopilot: setup.daemon === true }).catch((err: Error) => {
  console.error(`agent-fab: ${err.message}`);
  process.exit(1);
});
const renderer = await createCliRenderer({
  exitOnCtrlC: false,
  exitSignals: [],
  useKittyKeyboard: null,
  useMouse: setup.mouse ?? true,
  // clicks, dragging and the wheel are enough: each move would be sent through a slow connection
  enableMouseMovement: false,
  openConsoleOnError: false,
});

let leaving = false;
let close = () => {};
const leave = async (message: string | void, code: number) => {
  close();
  renderer.destroy();
  // until the terminal is as it was
  await renderer.closed.catch(() => {});
  if (message) console.error(message);
  process.exit(code);
};
const finish = async (action: () => Promise<string | void>) => {
  if (leaving) return;
  leaving = true;
  try {
    await leave(await action(), 0);
  } catch (err) {
    await leave(`agent-fab: ${(err as Error).message}`, 1);
  }
};

const quit = () =>
  finish(async () => {
    const active = remote.list().filter((r) => r.status === "running" || r.status === "waiting").length;
    remote.close();
    if (setup.daemon && active > 0) return `${active} run(s) keep running in the background. agent-fab opens them again; agent-fab stop ends them.`;
  });
const stop = () =>
  finish(async () => {
    await remote.shutdown();
    return "Stopped the agent-fab daemon of this repo.";
  });

/** Ends the shell that has the terminal now */
let shell: AbortController | undefined;
const openShellInTerminal = async (runId: string) => {
  if (shell) return;
  shell = new AbortController();
  let input: ReadStream | undefined;
  try {
    await renderer.suspend();
    try {
      // a stream of its own: ^D ends it for good, and the board still needs its keys
      input = new ReadStream(openSync("/dev/tty", "r"));
      process.stderr.write(`${shellHint(runId)}\n`);
      await remote.shell(runId, { stdin: input, stdout: process.stdout, stderr: process.stderr, signal: shell.signal });
    } finally {
      input?.destroy();
      await renderer.resume();
    }
  } finally {
    shell = undefined;
  }
};

const screen = mountScreen(renderer, {
  manager: remote,
  demo: setup.demo ?? false,
  backlog: new Backlog(remote.repo, { noGit: setup.demo ?? false }),
  onQuit: () => void quit(),
  onShell: openShellInTerminal,
  ...(setup.daemon ? { onStop: () => void stop() } : {}),
  onMark: (text) => void renderer.copyToClipboardOSC52(text),
  onFail: (err) => {
    if (leaving) return;
    leaving = true;
    void leave(`agent-fab: the board failed: ${err.stack ?? err.message}${setup.daemon ? "\nThe runs go on in the background; agent-fab opens them again." : ""}`, 1);
  },
});
// one action went wrong, not the board
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err: unknown) => {
    if (!leaving) screen.app.warn(`Internal error: ${err instanceof Error ? err.message : String(err)}`);
  });
}
close = screen.close;
remote.onClose(() => {
  if (leaving) return;
  leaving = true;
  void leave(setup.daemon ? `The agent-fab daemon of this repo stopped; see ${join(remote.repo, BOARD_DIR, "daemon.log")}.` : undefined, 1);
});
for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => void quit());
// ^C is a key on the board, but a signal while a shell has the terminal
process.on("SIGINT", () => (shell ? shell.abort() : void quit()));
if (!setup.demo) screen.app.offerResume();
if (setup.warning) screen.app.warn(setup.warning);
