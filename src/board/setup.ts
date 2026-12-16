// agent-fab init: set up a repo for agent-fab, step by step.
//
// 1. Is there a git repo? If not, create one (with a project skeleton for an empty directory),
//    and make sure it has a first commit.
// 2. Copy the bundled workflows to .board/workflows/ and write a template .board/check.sh; for a
//    Python project, ask whether the checks run ruff.
// 3. Ask for the repo's agent and write it to .board/config.json (kept when it exists).
// 4. Show check.sh, which decides whether a run's checks pass.
// 5. Commit .board/ (only .board/, other changes in the repo stay as they are).
//
// Every question has a default. With `yes` the defaults are taken without asking; without a
// terminal and without `yes`, agent-fab neither creates a repo nor commits, as before.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { type RuffRules, type Stack, checkTemplate, detectStack, isPython, ruffArgs, ruffCommand, ruffRules } from "./check-template.ts";
import { CONFIG_FILE, readBoardConfig, writeBoardConfig } from "./config.ts";
import { BUNDLED_WORKFLOWS } from "./manager.ts";
import { BUILTIN_AGENTS } from "../exec/agents.ts";
import { git, hasCommits } from "../exec/git.ts";

export type ProjectStack = "node" | "python" | "plain";
export const PROJECT_STACKS: readonly ProjectStack[] = ["node", "python", "plain"];

export interface Prompter {
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  choose<T extends string>(question: string, options: readonly T[], defaultOption: T): Promise<T>;
}

export interface SetupOptions {
  dir: string;
  /** project skeleton for a new, empty repo */
  stack?: ProjectStack;
  /** take every default without asking */
  yes?: boolean;
  /** questions can be asked (a terminal) */
  interactive?: boolean;
  prompt?: Prompter;
  log?: (line: string) => void;
  /** Proposed agent (--agent or AGENT_FAB_AGENT); default pi */
  agent?: string;
}

/** Answers every question with its default: for --yes */
const defaults: Prompter = {
  confirm: async (_question, defaultYes) => defaultYes,
  choose: async (_question, _options, defaultOption) => defaultOption,
};

async function gitTopLevel(dir: string): Promise<string | undefined> {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return undefined;
  }
}

async function hasAuthor(repo: string): Promise<boolean> {
  try {
    await git(repo, ["config", "user.name"]);
    await git(repo, ["config", "user.email"]);
    return true;
  } catch {
    return false;
  }
}

/** Commit with the configured author; agent-fab only as a fallback, without changing the config */
async function commit(repo: string, message: string, options: { paths?: string[]; allowEmpty?: boolean } = {}): Promise<void> {
  const author = (await hasAuthor(repo)) ? [] : ["-c", "user.name=agent-fab", "-c", "user.email=agent-fab@localhost"];
  const empty = options.allowEmpty ? ["--allow-empty"] : [];
  const only = options.paths ? ["--only", "--", ...options.paths] : [];
  await git(repo, [...author, "commit", "-q", "--no-verify", ...empty, "-m", message, ...only]);
}

function writeSkeleton(dir: string, stack: ProjectStack): void {
  const name = basename(dir);
  writeFileSync(join(dir, "README.md"), `# ${name}\n\nProject run with agent-fab.\n`);
  if (stack === "python") {
    writeFileSync(join(dir, ".gitignore"), "__pycache__/\n*.pyc\n.venv/\n.pytest_cache/\n");
    writeFileSync(join(dir, "pyproject.toml"), `[project]\nname = "${name}"\nversion = "0.0.0"\nrequires-python = ">=3.10"\n`);
  } else if (stack === "node") {
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    const pkg = { name, version: "0.0.0", private: true, type: "module", scripts: { test: "node --test" } };
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  } else {
    writeFileSync(join(dir, ".gitignore"), "");
  }
}

/**
 * The ruff a run's checks would find: the one on the PATH, or with uv the one the project locks
 * (a run's worktree gets its own .venv). `file` runs it here, as long as it is installed here.
 */
function findRuff(repo: string, stack: Stack): { installed: boolean; file?: string } {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const locked = stack === "python-uv" && /^name = "ruff"$/m.test(readFileSync(join(repo, "uv.lock"), "utf8"));
  const file = [...dirs, ...(locked ? [join(repo, ".venv", "bin")] : [])].map((dir) => join(dir, "ruff")).find((f) => existsSync(f));
  return { installed: locked || file !== undefined, ...(file ? { file } : {}) };
}

/** How many places ruff reports in the code there is, or why it could not check it */
function tryRuff(ruff: string, repo: string, rules: RuffRules): number | string {
  const r = spawnSync(ruff, [...ruffArgs(rules), "--no-cache", "--output-format", "json"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  try {
    return (JSON.parse(r.stdout) as unknown[]).length;
  } catch {
    const lines = (r.error?.message ?? r.stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.slice(0, 3).join(" · ") || `exit ${r.status}`;
  }
}

/**
 * Should the new check.sh of a Python project run ruff, and with which rules? The default is yes
 * if it is installed: a check.sh that calls a missing ruff fails every run.
 */
async function askForRuff(
  repo: string,
  stack: Stack,
  ask: ((question: string, defaultYes: boolean) => Promise<boolean>) | undefined,
  log: (line: string) => void,
): Promise<RuffRules | undefined> {
  const { installed, file } = findRuff(repo, stack);
  const rules = ruffRules(repo);
  if (!installed) log("  ruff, a linter for Python, is not installed (brew install ruff, or uv tool install ruff)");
  const question = `Run ruff in the checks (${rules === "errors" ? "real errors only, no style rules" : "with the project's own settings"})?`;
  if (!(ask ? await ask(question, installed) : installed)) return undefined;
  if (!installed) log("  the checks fail until ruff is installed");
  const found = file ? tryRuff(file, repo, rules) : 0;
  const command = ruffCommand(stack, rules);
  if (typeof found === "string") log(`  ruff could not check the code, so the checks will fail until that is solved (${command}): ${found}`);
  else if (found > 0) log(`  ruff reports ${found} place(s) in the code there is: fix them before the first run (${command}), or that run has to`);
  return rules;
}

/** Copy the bundled workflows and write the check.sh template; existing files are left untouched */
export function installBoardFiles(repo: string, log: (line: string) => void, options: { ruff?: RuffRules } = {}): void {
  const target = join(repo, ".board", "workflows");
  mkdirSync(target, { recursive: true });
  let created = 0;
  let skipped = 0;
  // recursive so prompt files (prompts/…) come along
  const copyTree = (src: string, dest: string) => {
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copyTree(from, to);
      } else if (existsSync(to) || existsSync(to.replace(/\.dot$/, ".fabro"))) {
        // a repo set up before the .dot extension has the same workflow as .fabro: keep that one
        skipped++;
      } else {
        copyFileSync(from, to);
        created++;
      }
    }
  };
  copyTree(BUNDLED_WORKFLOWS, target);
  log(`  .board/workflows/: ${created} file(s) created${skipped > 0 ? `, ${skipped} kept (exist already)` : ""}`);

  const checkFile = join(repo, ".board", "check.sh");
  if (existsSync(checkFile)) {
    log("  .board/check.sh: kept (exists already)");
  } else {
    const stack = detectStack(repo);
    writeFileSync(checkFile, checkTemplate(stack, options), { mode: 0o755 });
    log(`  .board/check.sh: created (template for ${stack === "unknown" ? "an unknown stack, adapt it" : stack}${options.ruff ? ", with ruff" : ""})`);
  }
}

/** Returns the exit code */
export async function setupRepo(options: SetupOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const canAsk = options.yes === true || options.interactive === true;
  const prompt = options.yes ? defaults : (options.prompt ?? defaults);
  const dir = resolve(options.dir);

  // ---- 1. git repo
  log("1. Git repository");
  let repo = existsSync(dir) ? await gitTopLevel(dir) : undefined;
  if (repo) {
    log(`  found: ${repo}${repo !== resolve(dir) ? ` (the repo of ${dir})` : ""}`);
    if (!(await hasCommits(repo))) {
      if (!canAsk || !(await prompt.confirm("The repo has no commit yet. Commit the files that are there as the first commit?", true))) {
        log("  agent-fab needs at least one commit. Commit something first, then run agent-fab init again.");
        return 1;
      }
      await git(repo, ["add", "-A"]);
      await commit(repo, "init", { allowEmpty: true });
      log("  created the first commit");
    }
  } else {
    if (!canAsk) {
      log(`  no git repository in ${dir}. Run agent-fab init in a terminal to create one, or pass --yes.`);
      return 1;
    }
    if (!(await prompt.confirm(`No git repository in ${dir}. Create one there?`, true))) {
      log("  nothing changed.");
      return 1;
    }
    mkdirSync(dir, { recursive: true });
    const empty = readdirSync(dir).length === 0;
    let stack: ProjectStack | undefined;
    if (empty) {
      stack = options.stack ?? (await prompt.choose("Project type for the skeleton (project file, README, .gitignore)", PROJECT_STACKS, "plain"));
    } else if (!(await prompt.confirm("The directory has files. Commit them as the first commit?", true))) {
      log("  nothing changed.");
      return 1;
    }
    await git(dir, ["init", "-q", "-b", "main"]);
    if (stack) writeSkeleton(dir, stack);
    await git(dir, ["add", "-A"]);
    await commit(dir, "init");
    repo = dir;
    log(`  created: ${dir} (branch main${stack ? `, ${stack} skeleton` : ", existing files"}, first commit)`);
  }

  // ---- 2. workflows and check.sh
  log("2. agent-fab files");
  const detected = detectStack(repo);
  const askRuff = !existsSync(join(repo, ".board", "check.sh")) && isPython(detected);
  const ruff = askRuff ? await askForRuff(repo, detected, canAsk ? (question, yes) => prompt.confirm(question, yes) : undefined, log) : undefined;
  installBoardFiles(repo, log, ruff ? { ruff } : {});

  // ---- 3. agent
  log("3. Agent");
  let config: { agent?: string } | undefined;
  try {
    config = readBoardConfig(repo);
  } catch (err) {
    log(`  ${(err as Error).message}: fix or delete it, then run agent-fab init again.`);
    return 1;
  }
  if (existsSync(join(repo, CONFIG_FILE))) {
    log(`  ${CONFIG_FILE}: kept (exists already${config.agent ? `, agent ${config.agent}` : ""})`);
  } else {
    const agents = BUILTIN_AGENTS.map((a) => a.id);
    const proposed = options.agent && agents.includes(options.agent) ? options.agent : "pi";
    const agent = canAsk ? await prompt.choose("Coding agent for this repo's runs (--agent and AGENT_FAB_AGENT still win)", agents, proposed) : proposed;
    writeBoardConfig(repo, { agent });
    log(`  ${CONFIG_FILE}: created (agent ${agent}; change it there, the daemon reads it when it starts)`);
  }

  // ---- 4. check.sh
  const checkFile = join(repo, ".board", "check.sh");
  log("4. .board/check.sh: every run's checks call it; it fails without tests. Adapt it to your project:");
  log("  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄");
  for (const line of readFileSync(checkFile, "utf8").trimEnd().split("\n")) log(`  ${line}`);
  log("  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄");

  // ---- 5. commit .board/
  log("5. Commit");
  await git(repo, ["add", "--", ".board"]);
  const staged = (await git(repo, ["diff", "--cached", "--name-only", "--", ".board"])).trim() !== "";
  if (!staged) {
    log("  nothing new in .board/ to commit.");
  } else if (canAsk && (await prompt.confirm("Commit .board/ now? Runs only see committed files.", true))) {
    await commit(repo, "Set up agent-fab", { paths: [".board"] });
    log("  committed .board/ (only .board/, nothing else in the repo).");
  } else {
    log("  not committed. Before the first run: git add .board && git commit -m \"Set up agent-fab\"");
  }

  log("");
  log("Ready. Next:");
  log(`  agent-fab ${repo}`);
  log("      open the board (n: new ticket, s: start it)");
  log("  pi install npm:agent-fab");
  log("      optional: see and answer the board from pi");
  return 0;
}
