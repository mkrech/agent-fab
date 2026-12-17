// The OpenTUI board on a daemon's control socket. agent-fab --ui opentui starts it with Bun
// (src/opentui.ts): bun main.ts <socket> [warning]

import { createCliRenderer } from "@opentui/core";
import { homedir } from "node:os";
import { readBoardConfig } from "../src/board/config.ts";
import { SavedRuns } from "../src/board/saved-runs.ts";
import { Backlog } from "../src/board/backlog.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { mountBoard } from "./board.ts";

const [socket, warning] = process.argv.slice(2);
if (!socket) {
  console.error("Start this board with agent-fab --ui opentui");
  process.exit(2);
}

const board = await RemoteBoard.connect(socket);
const renderer = await createCliRenderer({ exitOnCtrlC: false, exitSignals: [] });
let leaving = false;
const leave = (message: string | undefined, code: number) => {
  if (leaving) return;
  leaving = true;
  renderer.destroy();
  if (message) console.error(message);
  process.exit(code);
};
const quit = () => {
  const active = board.list().filter((r) => r.status === "running" || r.status === "waiting").length;
  const keep = active > 0 && !board.info.demo;
  leave(keep ? `${active} run(s) keep running in the background. agent-fab opens them again; agent-fab stop ends them.` : undefined, 0);
};
board.onClose(() => leave(`The agent-fab daemon of ${board.repo} stopped.`, 1));
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, quit);
const { demo } = board.info;
const zebra = () => {
  try {
    return readBoardConfig(board.repo).zebra !== false;
  } catch {
    return true;
  }
};
mountBoard(renderer, board, {
  onQuit: quit,
  backlog: new Backlog(board.repo, { noGit: demo }),
  demo,
  label: demo ? "simulated runs, no pi, no tokens" : board.repo.replace(homedir(), "~"),
  ...(demo ? {} : { saved: new SavedRuns(board.repo) }),
  zebra: zebra(),
  ...(warning ? { warning } : {}),
});
