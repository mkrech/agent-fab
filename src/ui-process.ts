// Starts the board's process (src/ui/main.ts). It runs on Bun, which OpenTUI needs and which comes
// with agent-fab's dependencies; agent-fab itself, its daemon and the runs stay on Node.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fabEnv } from "./env.ts";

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

/** Alpine and others without glibc need a Bun of their own */
function isMusl(): boolean {
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return header.glibcVersionRuntime === undefined;
}

/** agent-fab's Bun, or the one AGENT_FAB_BUN names; `from`: a file whose node_modules has it */
export function findBun(from: string = fileURLToPath(import.meta.url)): string {
  const own = fabEnv("BUN");
  if (own) {
    // a name alone is looked up in the PATH
    if (own.includes("/") && !existsSync(own)) throw new Error(`AGENT_FAB_BUN names ${own}, which is not there`);
    return own;
  }
  const require = createRequire(from);
  const find = (id: string, ...path: string[]): string | undefined => {
    try {
      const file = join(dirname(require.resolve(`${id}/package.json`)), ...path);
      return existsSync(file) ? file : undefined;
    } catch {
      return undefined;
    }
  };
  // the platform packages of the bun package, without it: its install script would only move the
  // binary, and npm warns about it. Some versions of npm install both kinds for Linux
  const id = `@oven/bun-${process.platform}-${process.arch === "arm64" ? "aarch64" : process.arch}`;
  const ids = process.platform === "linux" && isMusl() ? [`${id}-musl`, id] : [id, `${id}-musl`];
  const bun = ids.map((i) => find(i, "bin", "bun")).find((file) => file !== undefined);
  if (!bun) throw new Error(`The board needs Bun, which is missing for ${process.platform}-${process.arch}: install agent-fab again (npm must not leave out optional dependencies), or name one with AGENT_FAB_BUN`);
  return bun;
}

/** The terminal as it was, after a board that could not see to it: normal screen, cursor, no mouse reports, echo */
function restoreTerminal(): void {
  if (!process.stdout.isTTY) return;
  process.stdout.write("\u001b[?1049l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\u001b[?1004l\u001b[0m");
  spawnSync("stty", ["sane"], { stdio: "inherit" });
}

/** Show the board; resolves with the exit code once it is closed */
export function runUi(setup: UiSetup): Promise<number> {
  const bun = findBun();
  // .ts in a checkout, .js in the build
  const main = fileURLToPath(new URL(`./ui/main${extname(import.meta.url)}`, import.meta.url));
  return new Promise((resolve, reject) => {
    // its own directory: Bun reads .env and bunfig.toml of the one it starts in, not the repo's
    const child = spawn(bun, [main, JSON.stringify(setup)], { cwd: dirname(main), stdio: "inherit" });
    // the board restores the screen and ends; ^C is a key there, not a signal
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    const forward = (signal: NodeJS.Signals) => void child.kill(signal);
    for (const s of signals) process.on(s, forward);
    const done = () => {
      for (const s of signals) process.off(s, forward);
    };
    child.once("error", (err) => {
      done();
      reject(new Error(`The board could not be started (${bun}): ${err.message}`));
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
