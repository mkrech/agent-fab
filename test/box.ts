// The box for the tests: a sandbox that keeps a run's files itself (BoxProvider), as a clone in a
// temporary folder where the run's processes work. It stands in for the real box, so all of
// agent-fab but its provider is tested without Docker. It protects nothing.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunState } from "../src/engine/types.ts";
import { bringIn } from "../src/exec/box-git.ts";
import { removeNoFollow } from "../src/exec/private-fs.ts";
import { type BoxProvider, type Sandbox, type SandboxProcess, type SandboxRun, sandboxEnvironment } from "../src/exec/sandbox.ts";
import { wrapChild } from "../src/exec/wrap-child.ts";
import { tempDir } from "./helpers.ts";

export interface TestBox extends BoxProvider {
  /** What each opening was given */
  opened: SandboxRun[];
  removed: string[];
  /** Git commands that ran in the boxes, agent-fab's and those of command stages started as `git` */
  gitCalls: string[][];
  /** Every process started in a box */
  commands: { command: string; args: string[] }[];
  /** Runs whose box is open now */
  live: Set<string>;
  /** Where the run's files are */
  work(id: string): string;
  home(id: string): string;
  /** Removes the box as if somebody had deleted it by hand */
  lose(id: string): void;
  /** Deleting a box fails with this message */
  failRemove?: string;
  /** The ground under an open box goes away, such as Docker: its processes end and the provider says so */
  loseGround(id: string, why?: string): void;
  /** Boxes that were stopped because a daemon that died had left them */
  stoppedLeft: string[];
  /** What the provider was given to remove the boxes of runs that are gone */
  askedLeft: Parameters<NonNullable<BoxProvider["removeLeft"]>>[0][];
}

export interface TestBoxOptions {
  id?: string;
  /** More variables for every process in the box */
  env?: Record<string, string>;
  /** PATH in the box; default the host's */
  path?: string;
  /** The git program in the box; default the one in PATH */
  git?: string;
  /** Where a run's files are, instead of in a folder of the box's own */
  work?: (id: string) => string;
}

/** Writes into the files of a run that has ended, as a person who looks into its box does; the board is told */
export function writeByHand(box: Pick<TestBox, "work">, state: RunState, path: string, text = "by hand\n"): void {
  writeFileSync(join(box.work(state.id), path), text);
  state.box!.open = true;
}

export function createTestBox(options: TestBoxOptions = {}): TestBox {
  const root = tempDir("af-box-");
  const dirOf = (id: string) => join(root, id);
  const ground = new Map<string, (why: string) => void>();
  const box: TestBox = {
    stoppedLeft: [],
    askedLeft: [],
    loseGround: (id, why = "Docker does not answer") => ground.get(id)!(why),
    async stopLeft({ id }) {
      box.stoppedLeft.push(id);
    },
    async removeLeft(options) {
      box.askedLeft.push(options);
      return true;
    },
    id: options.id ?? "testbox",
    keepsFiles: true,
    opened: [],
    removed: [],
    gitCalls: [],
    commands: [],
    live: new Set(),
    work: options.work ?? ((id) => join(dirOf(id), "work")),
    home: (id) => join(dirOf(id), "home"),
    lose: (id) => removeNoFollow(dirOf(id)),
    async unavailable() {
      return undefined;
    },
    async exists({ id }) {
      return existsSync(dirOf(id));
    },
    async open(run): Promise<Sandbox> {
      if (box.live.has(run.id)) throw new Error(`the box of run ${run.id} is open already`);
      box.live.add(run.id);
      box.opened.push(run);
      const work = box.work(run.id);
      const home = box.home(run.id);
      const tmpdir = join(dirOf(run.id), "tmp");
      for (const dir of [work, home, tmpdir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const processes = new Set<SandboxProcess>();
      let closed = false;
      ground.set(run.id, (why) => {
        run.onLost?.(why);
        for (const proc of processes) void proc.stop();
      });
      const sandbox: Sandbox = {
        cwd: work,
        home,
        spawn(command, args, spawnOptions = {}) {
          if (closed) throw new Error("The sandbox was stopped");
          box.commands.push({ command, args: [...args] });
          if (command === "git") box.gitCalls.push([...args]);
          const env = {
            ...sandboxEnvironment({
              home,
              tmpdir,
              names: run.sandboxEnv ?? [],
              env: { ...options.env, ...spawnOptions.env },
              host: options.path === undefined ? process.env : { ...process.env, PATH: options.path },
            }),
            // the computer's own, which may have filters such as git-lfs (see helpers.ts); a real box has none of it
            GIT_CONFIG_SYSTEM: "/dev/null",
          };
          const child = spawn(command === "git" ? (options.git ?? command) : command, args, {
            cwd: work,
            env,
            stdio: [spawnOptions.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
            detached: true,
          });
          const proc = wrapChild(child, run.killGraceMs);
          processes.add(proc);
          void proc.exit.then(() => processes.delete(proc));
          return proc;
        },
        async stopAll() {
          closed = true;
          await Promise.all([...processes].map((proc) => proc.stop()));
          box.live.delete(run.id);
        },
      };
      try {
        if (!run.gitOnly) await run.prepareHome(home);
        await bringIn(sandbox, run, async (file) => {
          const inside = join(tmpdir, "in.bundle");
          copyFileSync(file, inside);
          return inside;
        });
      } catch (err) {
        await sandbox.stopAll!();
        throw err;
      }
      return sandbox;
    },
    async remove({ id }) {
      if (box.failRemove) throw new Error(box.failRemove);
      box.removed.push(id);
      removeNoFollow(dirOf(id));
    },
  };
  return box;
}
