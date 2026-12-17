// The board's process: it runs on Bun, which OpenTUI needs, and gets everything from the process
// that has the runs (the repo's daemon, or agent-fab itself for --demo and --no-daemon) through its
// control socket. bin/agent-fab.ts starts it (src/ui-process.ts).

import { createCliRenderer } from "@opentui/core";
import { join } from "node:path";
import { Backlog } from "../board/backlog.ts";
import type { Board } from "../board/board.ts";
import { BOARD_DIR } from "../board/manager.ts";
import { RemoteBoard } from "../control/remote-board.ts";
import type { UiSetup } from "../ui-process.ts";
import { mountScreen } from "./screen.ts";

const setup = JSON.parse(process.argv[2] ?? "{}") as Partial<UiSetup>;
if (!setup.socket) {
  console.error("This is the board's own process: start it with agent-fab");
  process.exit(2);
}

const remote = await RemoteBoard.connect(setup.socket).catch((err: Error) => {
  console.error(`agent-fab: ${err.message}`);
  process.exit(1);
});
// the autopilot lives in a daemon: a board of --demo or --no-daemon has none
const board: Board = setup.daemon ? remote : Object.create(remote, { autopilot: { value: undefined } });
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

const screen = mountScreen(renderer, {
  manager: board,
  demo: setup.demo ?? false,
  backlog: new Backlog(remote.repo, { noGit: setup.demo ?? false }),
  onQuit: () => void quit(),
  ...(setup.daemon ? { onStop: () => void stop() } : {}),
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
// text marked with the mouse goes to the clipboard, as the terminal cannot select it itself
renderer.on("selection", (selection) => {
  const text = selection.getSelectedText();
  if (text) renderer.copyToClipboardOSC52(text);
});
remote.onClose(() => {
  if (leaving) return;
  leaving = true;
  void leave(setup.daemon ? `The agent-fab daemon of this repo stopped; see ${join(remote.repo, BOARD_DIR, "daemon.log")}.` : undefined, 1);
});
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, () => void quit());
if (!setup.demo) screen.app.offerResume();
if (setup.warning) screen.app.warn(setup.warning);
