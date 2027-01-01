// Shared helpers for the tests: git with a fixed name and address, temporary folders that are
// removed after the file's tests, a repo made of files, waiting, environment changes and stripping
// terminal sequences. Helpers only sandbox tests need are in sandbox-helpers.ts.
// Each test file runs in its own process, so changes to the environment stay within one file.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeNoFollow } from "../src/exec/private-fs.ts";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
import { SHORT_TMP } from "./short-tmp.ts";

// Tests with filters must not see the machine's git configuration, such as LFS installed with
// `git lfs install --system`; a test that needs some sets GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM itself.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
delete process.env.GIT_CONFIG_NOSYSTEM;

/** The git program itself, also for tests that replace `git` in PATH */
export const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/** Run git in `cwd` as the test identity (Test <test@example.com>), trimmed */
export const git = (cwd: string, ...args: string[]) =>
  execFileSync(REAL_GIT, ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();

const tempDirs: string[] = [];
process.on("exit", () => {
  const errors: unknown[] = [];
  for (const dir of tempDirs) {
    try {
      removeNoFollow(dir); // unlike rmSync also with read-only folders inside
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "temporary folders left behind");
});

/** A temporary folder below the short temp base; removed after the file's tests */
export function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  tempDirs.push(dir);
  return dir;
}

/** Writes these files (path → text, bytes or JSON) below the folder */
export function writeFiles(root: string, files: Record<string, unknown>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" || content instanceof Uint8Array ? content : JSON.stringify(content));
  }
}

/** A repo with these files (path → text), committed as the test identity */
export function makeRepo(files: Record<string, string>): string {
  const repo = join(tempDir("agent-fab-repo-"), "app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  // for the commits agent-fab and its scripts make there; written directly, as two `git config` per repo add up
  appendFileSync(join(repo, ".git", "config"), "[user]\n\tname = Test\n\temail = test@example.com\n");
  writeFiles(repo, files);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  return repo;
}

/** Defines the filter of Git LFS in the repo's own configuration, as `git lfs install --local` does */
export function defineLfs(repo: string): void {
  git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
  git(repo, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
  git(repo, "config", "filter.lfs.required", "true");
}

/** Wait until check() is true; after the limit (20 s) it throws, naming what it waited for if given */
export async function waitFor(check: () => boolean, whatOrMs?: string | number, ms = 20_000): Promise<void> {
  const limit = typeof whatOrMs === "number" ? whatOrMs : ms;
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > limit) throw new Error(typeof whatOrMs === "string" ? `Timeout: ${whatOrMs}` : "Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function withEnv<T>(over: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(over)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Strip terminal escape sequences; for lines, trim trailing spaces and join them with newlines */
export function strip(text: string | readonly string[]): string {
  if (typeof text === "string") return stripTerminalSequences(text);
  return text.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}
