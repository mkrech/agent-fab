// agent-fab --ui opentui: the board of the package agent-fab-opentui (opentui-board/ in a checkout)
// instead of the one in src/tui/. OpenTUI needs Bun, so it is a process of its own on the daemon's
// control socket; its package brings Bun along, and agent-fab itself stays on Node.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fabEnv } from "./env.ts";
import { VERSION } from "./version.ts";

export const UIS = ["default", "opentui"] as const;
export type Ui = (typeof UIS)[number];

const PACKAGE = "agent-fab-opentui";

/** The board to open: --ui, then AGENT_FAB_UI, then the default one; throws on an unknown name */
export function chooseUi(flag: string | undefined, env: string | undefined): Ui {
  const ui = flag ?? (env || "default");
  if ((UIS as readonly string[]).includes(ui)) return ui as Ui;
  throw new Error(`Unknown board "${ui}" from ${flag !== undefined ? "--ui" : "AGENT_FAB_UI"} (available: ${UIS.join(", ")})`);
}

export interface OpentuiBoard {
  bun: string;
  entry: string;
  /** Its package: the working directory, as Bun reads .env and bunfig.toml of the one it starts in */
  dir: string;
}

/** Directory of the board's package: beside the sources in a checkout, else installed next to agent-fab */
function packageDir(): string | undefined {
  const checkout = fileURLToPath(new URL("../opentui-board", import.meta.url));
  if (existsSync(join(checkout, "main.ts"))) return checkout;
  try {
    return dirname(createRequire(import.meta.url).resolve(`${PACKAGE}/package.json`));
  } catch {
    return undefined;
  }
}

/** Find the board and its Bun (another one: AGENT_FAB_BUN); throws how to install what is missing */
export function findOpentui(dir = packageDir(), version = VERSION): OpentuiBoard {
  if (!dir) throw new Error(`The OpenTUI board is a package of its own: npm install -g ${PACKAGE}@${version}`);
  const source = join(dir, "main.ts");
  const inCheckout = existsSync(source);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string };
  // both speak the daemon's protocol, and the board carries its own copy of the client
  if (pkg.version !== version) throw new Error(`${PACKAGE} is ${pkg.version ?? "(no version)"}, agent-fab ${version}: npm install -g agent-fab@latest ${PACKAGE}@latest`);
  let bun = fabEnv("BUN") || undefined;
  if (!bun) {
    const require = createRequire(join(dir, "package.json"));
    const find = (id: string, ...path: string[]) => {
      try {
        const file = join(dirname(require.resolve(`${id}/package.json`)), ...path);
        return existsSync(file) ? file : undefined;
      } catch {
        return undefined;
      }
    };
    // bun's install script moves the binary into the bun package; without install scripts
    // (--ignore-scripts) it is still in the platform's package, and bun's own is a stub
    const arch = process.arch === "arm64" ? "aarch64" : process.arch;
    bun = find(`@oven/bun-${process.platform}-${arch}`, "bin", "bun") ?? find("bun", "bin", "bun.exe");
  }
  if (!bun) throw new Error(inCheckout ? `The OpenTUI board is not installed: npm ci --prefix ${dir}` : `${PACKAGE} has no Bun for ${process.platform}-${process.arch}; set AGENT_FAB_BUN to one`);
  return { bun, entry: inCheckout ? source : join(dir, "dist", "main.js"), dir };
}

/** Show the board of the daemon on this socket; resolves with the exit code once it is closed */
export function runOpentui(found: OpentuiBoard, socket: string, warning?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(found.bun, [found.entry, socket, ...(warning ? [warning] : [])], { cwd: found.dir, stdio: "inherit" });
    // the board restores the screen and then ends; ^C is a key there, not a signal
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    const forward = (signal: NodeJS.Signals) => void child.kill(signal);
    for (const s of signals) process.on(s, forward);
    const done = () => {
      for (const s of signals) process.off(s, forward);
    };
    child.once("error", (err) => {
      done();
      reject(new Error(`The OpenTUI board could not be started (${found.bun}): ${err.message}`));
    });
    child.once("exit", (code) => {
      done();
      resolve(code ?? 1);
    });
  });
}
