// Starts the board's process (src/ui/main.ts): on the same Node, which runs OpenTUI through its
// foreign function interface (node:ffi, Node >= 26.4). A process of its own all the same: the
// daemon and the runs go on if the board fails.

import { spawn, spawnSync } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "./env.ts";

/** What the board's process is told */
export interface UiSetup {
  /** Control socket of the process that has the runs */
  socket: string;
  /** It is the repo's daemon: the runs go on without the board */
  daemon: boolean;
  demo: boolean;
  /** Shown when the board opens */
  warning?: string;
  /** false: the terminal keeps the mouse, e.g. to select text */
  mouse?: boolean;
}

/** Alpine and others without glibc need OpenTUI's library for musl, which it does not find itself */
function isMusl(): boolean {
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return header.glibcVersionRuntime === undefined;
}

/** How the board's process is started: this Node with FFI, and OpenTUI's library for musl where there is no glibc */
export function uiCommand(
  main: string,
  setup: UiSetup,
  env: NodeJS.ProcessEnv = process.env,
  musl: () => boolean = () => process.platform === "linux" && isMusl(),
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  // --experimental-ffi: Node 26.4 to 26.8 need it; the warning about it would land on the board
  const args = ["--experimental-ffi", "--disable-warning=ExperimentalWarning", main, JSON.stringify(setup)];
  // one the user set wins; OpenTUI reads it on its first import, so it must be there when the process starts
  const libc = env.OPENTUI_LIBC === undefined && musl() ? { OPENTUI_LIBC: "musl" } : {};
  return { command: process.execPath, args, env: cleanEnv({ ...env, ...libc }) };
}

/** The terminal as it was, after a board that could not see to it: normal screen, cursor, no mouse reports, echo */
function restoreTerminal(): void {
  if (!process.stdout.isTTY) return;
  process.stdout.write("\u001b[?1049l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\u001b[?1004l\u001b[0m");
  spawnSync("stty", ["sane"], { stdio: "inherit" });
}

/** Show the board; resolves with the exit code once it is closed */
export function runUi(setup: UiSetup): Promise<number> {
  // .ts in a checkout, .js in the build
  const main = fileURLToPath(new URL(`./ui/main${extname(import.meta.url)}`, import.meta.url));
  const { command, args, env } = uiCommand(main, setup);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    // the board restores the screen and ends; ^C is a key there, not a signal
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    const forward = (signal: NodeJS.Signals) => void child.kill(signal);
    for (const s of signals) process.on(s, forward);
    const done = () => {
      for (const s of signals) process.off(s, forward);
    };
    child.once("error", (err) => {
      done();
      reject(new Error(`The board could not be started (${command}): ${err.message}`));
    });
    child.once("exit", (code, signal) => {
      done();
      if (signal) {
        restoreTerminal();
        console.error(`The board was ended by ${signal}.${setup.daemon ? " The runs go on in the background; agent-fab opens them again." : ""}`);
      }
      resolve(code ?? 1);
    });
  });
}
