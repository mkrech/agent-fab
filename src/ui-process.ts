// Starts the board's process (src/ui/main.ts). It runs on Bun, which OpenTUI needs and which comes
// with agent-fab's dependencies; agent-fab itself, its daemon and the runs stay on Node.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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

/** agent-fab's Bun, or the one AGENT_FAB_BUN names; `from`: a file whose node_modules has it */
export function findBun(from: string = fileURLToPath(import.meta.url)): string {
  const own = fabEnv("BUN");
  if (own) return own;
  const require = createRequire(from);
  const find = (id: string, ...path: string[]): string | undefined => {
    try {
      const file = join(dirname(require.resolve(`${id}/package.json`)), ...path);
      return existsSync(file) ? file : undefined;
    } catch {
      return undefined;
    }
  };
  // bun's install script moves the binary from the platform's package into bun's own; without
  // install scripts (--ignore-scripts) it stays there, and the one in bun's is a stub
  const arch = process.arch === "arm64" ? "aarch64" : process.arch;
  const bun = find(`@oven/bun-${process.platform}-${arch}`, "bin", "bun") ?? find("bun", "bin", "bun.exe");
  if (!bun) throw new Error(`The board needs Bun, which is missing for ${process.platform}-${process.arch}: install agent-fab again (with its optional dependencies), or name one with AGENT_FAB_BUN`);
  return bun;
}

/** Show the board; resolves with the exit code once it is closed */
export function runUi(setup: UiSetup): Promise<number> {
  const bun = findBun();
  // .ts in a checkout, .js in the build
  const main = fileURLToPath(import.meta.url).replace(/ui-process\.(ts|js)$/, join("ui", "main.$1"));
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
    child.once("exit", (code) => {
      done();
      resolve(code ?? 1);
    });
  });
}
