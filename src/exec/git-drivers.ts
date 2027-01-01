// Git filter and merge drivers the files of a run use (`git check-attr`) or its git attributes name,
// and the definitions of exactly these drivers in the repo's own configuration. A run in a box gets
// them in its git configuration, and before its first stage each driver's program must be there.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SetupError } from "../engine/types.ts";
import { GitError, NO_PROGRAMS, commitOf, git, gitInSandbox, gitWithInput, parseConfigList, runInSandbox } from "./git-run.ts";
import type { Sandbox } from "./sandbox.ts";

/** Merge drivers git has built in, in git's own spelling; they need no definition */
const BUILTIN_MERGE_DRIVERS = new Set(["text", "binary", "union"]);
/** What check-attr prints when the attribute names no driver */
const NO_DRIVER = new Set(["", "unspecified", "set", "unset"]);
/** The variables of a definition that hold a command */
const COMMANDS = { filter: ["clean", "smudge", "process"], merge: ["driver"] } as const;

const LFS_ADVICE = "For Git LFS run `git lfs install --local` in the repo. ";
const PROGRAM_ADVICE = "A filter or merge driver program the box needs belongs in `.board/sandbox/setup.sh`.";

/** A filter or merge driver that a file uses or an attributes file names */
interface UsedDriver {
  kind: keyof typeof COMMANDS;
  name: string;
  /** An example file with this attribute, or the attributes file naming it when no file matches yet */
  file: string;
  /** `file` is the attributes file naming the driver, not an example file */
  inAttributes?: boolean;
}

interface AttributeFile {
  path: string;
  text: string;
}

/** A line of an attributes file as git reads it: the attributes of a pattern, or of the macro it defines */
interface AttributeLine {
  macro?: string;
  attributes: string[];
}

/** Definitions of drivers: git's configuration key, such as filter.lfs.clean, with its value */
type Definitions = Map<string, string>;

interface RepoDrivers {
  used: UsedDriver[];
  definitions: Definitions;
  /** Used drivers that keep a run from starting, as the repo's own configuration has no command for them */
  notDefined: UsedDriver[];
}

const idOf = ({ kind, name }: UsedDriver) => `${kind}.${name}`;
/** The driver a configuration key such as filter.lfs.clean belongs to, as idOf() names it */
const driverOfKey = (key: string) => key.slice(0, key.lastIndexOf("."));

/** What a commit says about attributes: `git check-attr` for all files (file, attribute and value in turn), and its `.gitattributes` files */
async function attributesOf(repo: string, commit: string): Promise<{ checked: string[]; files: AttributeFile[] }> {
  const dir = mkdtempSync(join(tmpdir(), "agent-fab-index-"));
  try {
    // an index of its own, as the commit need not be checked out; check-attr --source needs git 2.40
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    await git(repo, [...NO_PROGRAMS, "read-tree", commit], env);
    const paths = await git(repo, [...NO_PROGRAMS, "ls-files", "-z"], env);
    const [checked, listed] = await Promise.all([
      gitWithInput(repo, [...NO_PROGRAMS, "check-attr", "--cached", "-z", "--stdin", "filter", "merge"], paths, env),
      git(repo, [...NO_PROGRAMS, "ls-files", "-s", "-z", "--", ":(glob)**/.gitattributes"], env),
    ]);
    return { checked: checked.toString().split("\0"), files: await attributeFiles(repo, listed) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The files in what `git ls-files -s -z` printed, with their text; git reads no attributes through a symlink */
async function attributeFiles(repo: string, listed: string): Promise<AttributeFile[]> {
  const entries = [...listed.matchAll(/(?<=^|\0)100\d{3} (\S+) \d\t([^\0]+)\0/g)].map(([, blob, path]) => ({ blob: blob!, path: path! }));
  if (entries.length === 0) return [];
  const output = await gitWithInput(repo, [...NO_PROGRAMS, "cat-file", "--batch"], entries.map(({ blob }) => `${blob}\n`).join(""));
  let at = 0;
  return entries.map(({ blob, path }) => {
    const start = output.indexOf("\n", at) + 1;
    const size = output.toString("utf8", at, start - 1).split(" ")[2];
    if (!size) throw new GitError(`git cat-file --batch: ${blob} is missing`);
    const end = start + Number(size);
    at = end + 1;
    return { path, text: output.toString("utf8", start, end) };
  });
}

/** The host's `.git/info/attributes`, where git reads it for this repo, if it is there */
async function hostInfoAttributes(repo: string): Promise<AttributeFile[]> {
  const path = (await git(repo, [...NO_PROGRAMS, "rev-parse", "--git-path", "info/attributes"])).trim();
  try {
    return [{ path, text: readFileSync(resolve(repo, path), "utf8") }];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** An attribute name git accepts */
const ATTRIBUTE_NAME = /^(?!-|builtin_)[-\w.]+$/;

/** The lines of an attributes file that count for git: only a pattern may be quoted, and one wrong name drops its line */
function attributeLines(text: string): AttributeLine[] {
  return text.replace(/^\uFEFF/, "").split("\n").flatMap((raw) => {
    const line = raw.replace(/^[ \t\r]+/, "");
    if (!line || line.startsWith("#")) return [];
    const pattern = /^(?:"(?:[^"\\]|\\.)*"|[^ \t\r]+)/.exec(line)![0];
    const attributes = line.slice(pattern.length).split(/[ \t\r]+/).filter(Boolean);
    if (!attributes.every((attribute) => ATTRIBUTE_NAME.test(attribute.replace(/^[-!]/, "").split("=", 1)[0]!))) return [];
    const macro = /^\[attr\](.+)$/.exec(pattern)?.[1];
    if (macro) return [{ macro, attributes }];
    return pattern.startsWith("!") ? [] : [{ attributes }];
  });
}

/** The filter and merge drivers the files of the commits have or their attributes files name, each with a file to show */
async function usedDrivers(repo: string, commits: readonly string[]): Promise<UsedDriver[]> {
  const found = new Map<string, UsedDriver>();
  const add = (driver: UsedDriver) => {
    const { kind, name } = driver;
    if (NO_DRIVER.has(name) || (kind === "merge" && BUILTIN_MERGE_DRIVERS.has(name))) return;
    if (!found.has(idOf(driver))) found.set(idOf(driver), driver);
  };
  const [info, ...read] = await Promise.all([hostInfoAttributes(repo), ...commits.map((commit) => attributesOf(repo, commit))]);
  // first the files of all commits: a file that uses the driver says more than an attributes file
  for (const { checked } of read) {
    for (let i = 0; i + 2 < checked.length; i += 3) {
      const [file, kind, name] = checked.slice(i, i + 3) as [string, UsedDriver["kind"], string];
      add({ kind, name, file });
    }
  }
  for (const { files } of read) {
    const parsed = [...files, ...info].map(({ path, text }) => ({ path, lines: attributeLines(text) }));
    const macros = new Map<string, string[]>();
    for (const { path, lines } of parsed) {
      // git takes macro definitions only from the top-level .gitattributes and info/attributes
      if (path.endsWith("/.gitattributes")) continue;
      for (const { macro, attributes } of lines) if (macro) macros.set(macro, attributes);
    }
    for (const { path, lines } of parsed) {
      // a Set also goes through what is added on the way, and each macro only once, even one that names itself
      const attributes = new Set(lines.flatMap((line) => (line.macro ? [] : line.attributes)));
      for (const attribute of attributes) {
        const [, kind, name] = /^(filter|merge)=(.*)$/s.exec(attribute) ?? [];
        if (kind) add({ kind: kind as UsedDriver["kind"], name: name!, file: path, inAttributes: true });
        else for (const inner of macros.get(attribute) ?? []) attributes.add(inner);
      }
    }
  }
  return [...found.values()];
}

/** The driver definitions in what `git config -z --list` printed */
function definitionsIn(listing: string): Definitions {
  return new Map(parseConfigList(listing).filter(({ key }) => /^(?:filter|merge)\..+\./s.test(key)).map(({ key, value }) => [key, value]));
}

function commandsOf(definitions: Definitions, driver: UsedDriver): string[] {
  return COMMANDS[driver.kind].map((variable) => definitions.get(`${idOf(driver)}.${variable}`) ?? "").filter((command) => command.trim() !== "");
}

/** Whether the box can work with this driver as the host does: git takes a merge driver's empty command for one, too */
function definesDriver(definitions: Definitions, driver: UsedDriver): boolean {
  return driver.kind === "merge" ? definitions.has(`${idOf(driver)}.driver`) : commandsOf(definitions, driver).length > 0;
}

/** The drivers the commits use, and the repo's own definitions of exactly these */
async function repoDrivers(repo: string, commits: readonly string[]): Promise<RepoDrivers> {
  const used = await usedDrivers(repo, commits);
  if (used.length === 0) return { used, definitions: new Map(), notDefined: [] };
  const ids = new Set(used.map(idOf));
  // not the global and system configuration, which the box does not have
  const local = definitionsIn(await git(repo, ["config", "-z", "--local", "--includes", "--list"]));
  const definitions = new Map([...local].filter(([key]) => ids.has(driverOfKey(key))));
  const missing = used.filter((driver) => !definesDriver(definitions, driver));
  if (!missing.some(({ kind }) => kind === "merge")) return { used, definitions, notDefined: missing };
  // A merge driver no configuration mentions is no error: git uses its built-in merge, in the box too.
  // With any variable of it, even without a command, git does not.
  const everywhere = definitionsIn(await git(repo, ["config", "-z", "--includes", "--list"]));
  const known = new Set([...everywhere.keys()].map(driverOfKey));
  return { used, definitions, notDefined: missing.filter((driver) => driver.kind === "filter" || known.has(idOf(driver))) };
}

const describe = ({ kind, name, file, inAttributes }: UsedDriver) =>
  `the ${kind} driver "${name}" (${inAttributes ? "named in" : "for example in"} ${file})`;

function notDefinedMessage(drivers: readonly UsedDriver[]): string {
  const many = drivers.length > 1;
  const has = (kind: UsedDriver["kind"]) => drivers.some((driver) => driver.kind === kind);
  return (
    `The repo's files or git attributes name ${many ? "git drivers that are" : "a git driver that is"} not defined in the repo's own git configuration: ${drivers.map(describe).join(", ")}. ` +
    (has("filter") ? LFS_ADVICE : "") +
    (has("merge") ? "Set the command of a merge driver with `git config merge.<name>.driver` in the repo, or remove its global or system definition: the box does not have that and would merge in another way than the host. " : "") +
    `${PROGRAM_ADVICE} No sandboxed run starts until ${many ? "they are" : "it is"} defined there; remove the attribute or set "sandbox": "none" in .board/config.json.`
  );
}

/**
 * Why no sandboxed run can work with the files of these refs because of a driver they use (undefined:
 * it can). A ref that does not exist has no files; what needs it says so itself.
 */
export async function repoDriverBlocker(repo: string, refs: readonly string[]): Promise<string | undefined> {
  try {
    const commits = (await Promise.all(refs.map((ref) => commitOf(repo, ref)))).filter((commit) => commit !== undefined);
    const { notDefined } = await repoDrivers(repo, [...new Set(commits)]);
    return notDefined.length > 0 ? notDefinedMessage(notDefined) : undefined;
  } catch (err) {
    return `Could not read the repo's git configuration and attributes for its filter and merge drivers: ${(err as Error).message}. No sandboxed run starts until they can be read; fix the repo and restart the daemon.`;
  }
}

/** A word of a shell command that stands for itself, up to a space or an operator that ends the command */
const PLAIN_WORD = /\s*((?:[^\s'"\\;|&<>()$`]|'[^']*'|"[^"\\$`]*"|\\.)+)(?=$|[\s;|&])/sy;

/**
 * The program a shell command starts, after leading variable assignments; `git lfs` starts `git-lfs`.
 * Undefined when only the shell in the box could tell, such as for `"$HOME/bin/tool"`.
 */
export function programOf(command: string): string | undefined {
  const words = new RegExp(PLAIN_WORD);
  const next = () => words.exec(command)?.[1];
  let word = next();
  while (word && /^[A-Za-z_]\w*=/.test(word)) word = next();
  if (!word || word.startsWith("~")) return undefined;
  const program = word.replace(/'([^']*)'|"([^"]*)"|\\(.)/gs, "$1$2$3");
  return program === "git" && next() === "lfs" ? "git-lfs" : program;
}

/** Those of the programs that are not in the box */
async function missingPrograms(sandbox: Sandbox, programs: readonly string[]): Promise<Set<string>> {
  if (programs.length === 0) return new Set();
  const script = 'for program; do command -v "$program" >/dev/null 2>&1 || printf "%s\\0" "$program"; done';
  const { code, stdout, stderr, error } = await runInSandbox(sandbox, "/bin/sh", ["-c", script, "sh", ...programs]);
  if (code !== 0 || error) throw new Error(`Could not look for the programs of the git drivers in the box: ${stderr.trim() || error?.message || `exit ${code}`}`);
  return new Set(stdout.split("\0").filter(Boolean));
}

/**
 * Put the definitions of exactly the drivers the commits use or name into the box's git
 * configuration, removing any other, and check that each driver's program is in the box. `kept`: the
 * box is from before, so a changed setup.sh does not change its programs any more.
 */
export async function configureBoxDrivers(sandbox: Sandbox, repo: string, commits: readonly string[], options: { kept?: boolean } = {}): Promise<void> {
  const { used, definitions, notDefined } = await repoDrivers(repo, commits);
  if (notDefined.length > 0) throw new SetupError(notDefinedMessage(notDefined));

  const inBox = definitionsIn(await gitInSandbox(sandbox, ["config", "--local", "-z", "--list"]));
  // one after the other: each write locks the configuration
  for (const [key, value] of inBox) if (definitions.get(key) !== value) await gitInSandbox(sandbox, ["config", "--local", "--unset-all", key]);
  for (const [key, value] of definitions) if (inBox.get(key) !== value) await gitInSandbox(sandbox, ["config", "--local", "--add", "--", key, value]);

  const needed = used.flatMap((driver) => {
    const programs = commandsOf(definitions, driver).map(programOf).filter((program) => program !== undefined);
    return [...new Set(programs)].map((program) => ({ driver, program }));
  });
  const missing = await missingPrograms(sandbox, [...new Set(needed.map(({ program }) => program))]);
  const list = needed
    .filter(({ program }) => missing.has(program))
    .map(({ driver, program }) => `${describe(driver)} needs the program "${program}", which is missing in the box`);
  if (list.length === 0) return;
  throw new SetupError(
    `The run cannot work in its box: ${list.join("; ")}. ${LFS_ADVICE}${PROGRAM_ADVICE} ` +
      (options.kept ? "This box keeps the programs it was made with, so discard the run and start it again after that. " : "") +
      'No stage runs until then; remove the attribute or set "sandbox": "none" in .board/config.json.',
  );
}
