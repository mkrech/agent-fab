// The repo's own agent-fab settings: .board/config.json, committed with the repo.
//
//   { "agent": "opencode", "sandbox": "none", "sandboxEnv": ["OPENAI_API_KEY"], "sandboxRead": ["~/.config/opencode"], "sandboxHosts": ["registry.npmjs.org", "*.example.com:443"], "zebra": false }
//   agent: pi, opencode or claude (see docs/workflows.md and docs/claude-code.md).
//
// agent: the agent of nodes without an agent attribute, when neither --agent nor AGENT_FAB_AGENT
// names one (default pi). Read when the board or its daemon starts; a running daemon keeps the
// agent it started with.
// sandbox: the sandbox provider of the runs, e.g. "none" (default none). Read from the main
// checkout when the daemon starts; a run cannot change its own sandbox and a running daemon keeps
// the provider it started with.
// sandboxEnv: names of host environment variables to pass into a sandboxed run. Names only, never
// values, so that no secret ends up in git. A name whose variable is not set on the host is
// reported once in the run's log.
// sandboxRead: paths of the host a sandboxed run may read (in addition to what the agent backends
// need). Paths that would open the whole home, the main checkout as a whole or its .board folder,
// ~/.ssh or the login of gh or glab are refused (case-insensitively, as macOS paths may be written).
// sandboxFilters: names of git filter/merge/diff drivers the person allows to run on the host for
// sandboxed runs, in addition to plain git-lfs, "git lfs" and git-crypt commands.
// sandboxHosts: hosts every process of a sandboxed run may reach, agents and command stages, in
// addition to what an agent needs for its model. Entries are host, host:port or *.example.com;
// "*" allows every host. Nothing of a provider's own format belongs here.
// sandboxEnv, sandboxRead, sandboxFilters and sandboxHosts are read from the main checkout when
// the daemon starts, as sandbox.
// zebra: false turns off the board list's background on every other line and on the selected one,
// which suits dark terminal themes but not light ones (default true). Read when the board opens.

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { sandboxProviderIds } from "../exec/sandbox.ts";

export const CONFIG_FILE = join(".board", "config.json");

export interface BoardConfig {
  agent?: string;
  sandbox?: string;
  sandboxEnv?: string[];
  sandboxRead?: string[];
  sandboxFilters?: string[];
  sandboxHosts?: string[];
  zebra?: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function validHostName(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split(".").every((label) => HOST_LABEL.test(label));
}

/**
 * Why an entry of sandboxHosts is not a host: a URL, a path, an empty name, a bad port or a
 * malformed wildcard. undefined when the entry is `host`, `host:port`, `*.example.com` (with an
 * optional port) or `*`.
 */
export function sandboxHostProblem(entry: string): string | undefined {
  if (entry === "") return "the name is empty";
  if (entry.includes("://")) return "a URL is not a host";
  if (entry.includes("/") || entry.includes("\\")) return "a path is not a host";
  if (/[\s?#@]/.test(entry)) return "not a host";
  if (entry === "*") return undefined;
  let hostPart = entry;
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close === -1) return "unclosed IPv6 address";
    hostPart = entry.slice(0, close + 1);
    const rest = entry.slice(close + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return "unexpected text after an IPv6 address";
      const port = rest.slice(1);
      if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return `port "${port}" is not 1-65535`;
    }
    if (isIP(hostPart.slice(1, -1)) !== 6) return "not an IPv6 address";
    return undefined;
  }
  const colon = entry.indexOf(":");
  if (colon !== -1) {
    if (entry.indexOf(":", colon + 1) !== -1) return "an IPv6 address must be in brackets, e.g. [::1]";
    hostPart = entry.slice(0, colon);
    const port = entry.slice(colon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return `port "${port}" is not 1-65535`;
  }
  if (hostPart === "") return "the host is empty";
  if (hostPart.includes("*")) {
    if (!hostPart.startsWith("*.") || hostPart.indexOf("*", 1) !== -1) return "a wildcard is only allowed as *.example.com";
    const domain = hostPart.slice(2);
    if (!domain.includes(".") || !validHostName(domain)) return "a wildcard needs a domain with at least two parts, e.g. *.example.com";
    return undefined;
  }
  if (isIP(hostPart) === 4 || isIP(hostPart) === 6) return undefined;
  if (!validHostName(hostPart)) return "not a host name or IP address";
  return undefined;
}

/** Expand a path of sandboxRead: ~ and ~/… from the person's home, relative ones from the repo */
export function resolveSandboxReadPath(path: string, repo: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return resolve(repo, trimmed);
}

/**
 * Is child the parent itself or inside it? ("/" contains every absolute path). Compared without
 * letter case, because macOS file systems treat paths differing only in case as the same.
 */
function atOrUnder(child: string, parent: string): boolean {
  const c = child.toLowerCase();
  const p = parent.toLowerCase();
  if (p === parse(p).root) return c.startsWith(p);
  return c === p || c.startsWith(`${p}${sep}`);
}

function overlaps(a: string, b: string): boolean {
  return atOrUnder(a, b) || atOrUnder(b, a);
}

/** Existing path and its real path when a symlink resolves elsewhere */
function spellings(path: string): string[] {
  const resolved = resolve(path);
  const out = [resolved];
  try {
    const real = realpathSync(resolved);
    if (real !== resolved) out.push(real);
  } catch {
    // not there yet
  }
  return out;
}

/**
 * Why a sandboxRead path is refused: it would open the whole home, the main checkout as a whole or
 * a folder that contains it, the main checkout's .board folder, ~/.ssh, or the login of gh or
 * glab. undefined when the path is fine. `repo` resolves relative paths.
 */
export function sandboxReadProblem(path: string, repo: string): string | undefined {
  const target = resolveSandboxReadPath(path, repo);
  const realTarget = existsSync(target) ? realpathSync(target) : target;
  const raw = path.trim();
  for (const h of spellings(homedir())) {
    // the path is the home or a folder that contains it: it would open everything
    if (atOrUnder(h, target) || atOrUnder(h, realTarget)) {
      return `sandboxRead must not open the whole home directory (${raw})`;
    }
  }
  const repos = spellings(repo);
  for (const r of repos) {
    // the main checkout as a whole, or a folder that contains it
    if (atOrUnder(r, target) || atOrUnder(r, realTarget)) {
      return `sandboxRead must not open the main checkout (${raw})`;
    }
  }
  for (const r of repos) {
    const board = join(r, ".board");
    // the main checkout's .board folder (or anything inside or containing it)
    if (overlaps(target, board) || overlaps(realTarget, board)) {
      return `sandboxRead must not open the main checkout's .board folder (${raw})`;
    }
  }
  const home = resolve(homedir());
  const env = process.env;
  const expand = (p: string) => resolve(home, p);
  const ghDirs = new Set([join(home, ".config", "gh")]);
  const glabDirs = new Set([
    join(home, ".config", "glab-cli"),
    join(home, ".config", "glab"),
    join(home, "Library", "Application Support", "glab-cli"),
  ]);
  // gh prefers GH_CONFIG_DIR, then XDG_CONFIG_HOME; glab prefers GLAB_CONFIG_DIR, then XDG_CONFIG_HOME
  // (on macOS its default without XDG_CONFIG_HOME is ~/Library/Application Support/glab-cli).
  if (env.XDG_CONFIG_HOME) {
    const xdg = expand(env.XDG_CONFIG_HOME);
    ghDirs.add(join(xdg, "gh"));
    glabDirs.add(join(xdg, "glab-cli"));
  }
  if (env.GH_CONFIG_DIR) ghDirs.add(expand(env.GH_CONFIG_DIR));
  if (env.GLAB_CONFIG_DIR) glabDirs.add(expand(env.GLAB_CONFIG_DIR));
  const sensitive: { paths: Iterable<string>; what: string }[] = [
    { paths: [join(home, ".ssh")], what: "~/.ssh" },
    { paths: ghDirs, what: "the login of gh" },
    { paths: glabDirs, what: "the login of glab" },
  ];
  for (const { paths, what } of sensitive) {
    for (const p of paths) {
      const resolved = resolve(p);
      const cands = [resolved];
      try {
        const real = realpathSync(resolved);
        if (real !== resolved) cands.push(real);
      } catch {
        // not there
      }
      for (const c of cands) {
        if (overlaps(target, c) || overlaps(realTarget, c)) return `sandboxRead must not open ${what} (${raw})`;
      }
    }
  }
  return undefined;
}

/**
 * The repo's .board/config.json; {} without one. Throws, naming the file, when it is not valid.
 * `knownSandboxes`: the sandbox provider names; default the providers agent-fab brings.
 */
export function readBoardConfig(repo: string, knownSandboxes: readonly string[] = sandboxProviderIds()): BoardConfig {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return {};
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${file} must hold a JSON object, e.g. {"agent": "opencode"}`);
  const { agent, zebra, sandbox, sandboxEnv, sandboxRead, sandboxFilters, sandboxHosts } = data as Record<string, unknown>;
  if (agent !== undefined && (typeof agent !== "string" || agent.trim() === "")) throw new Error(`${file}: agent must be the name of an agent, e.g. "opencode"`);
  if (sandbox !== undefined && (typeof sandbox !== "string" || sandbox.trim() === "")) throw new Error(`${file}: sandbox must be the name of a sandbox provider, e.g. "none"`);
  if (zebra !== undefined && typeof zebra !== "boolean") throw new Error(`${file}: zebra must be true or false`);
  const sandboxName = sandbox === undefined ? undefined : (sandbox as string).trim();
  if (sandboxName !== undefined && !knownSandboxes.includes(sandboxName)) {
    throw new Error(`${file}: Unknown sandbox "${sandboxName}" (available: ${knownSandboxes.join(", ") || "none"})`);
  }
  const envNames = readStringList(file, "sandboxEnv", sandboxEnv, (name) => {
    if (!ENV_NAME.test(name)) {
      throw new Error(`${file}: sandboxEnv must hold variable names only, not values (e.g. "OPENAI_API_KEY")`);
    }
  });
  const readPaths = readStringList(file, "sandboxRead", sandboxRead, (path) => {
    const problem = sandboxReadProblem(path, repo);
    if (problem) throw new Error(`${file}: ${problem}`);
  });
  const filterNames = readStringList(file, "sandboxFilters", sandboxFilters);
  const hostNames = readSandboxHosts(file, sandboxHosts);
  return {
    ...(agent === undefined ? {} : { agent: agent.trim() }),
    ...(sandboxName === undefined ? {} : { sandbox: sandboxName }),
    ...(envNames === undefined ? {} : { sandboxEnv: envNames }),
    ...(readPaths === undefined ? {} : { sandboxRead: readPaths }),
    ...(filterNames === undefined ? {} : { sandboxFilters: filterNames }),
    ...(hostNames === undefined ? {} : { sandboxHosts: hostNames }),
    ...(zebra === undefined ? {} : { zebra }),
  };
}

/** sandboxHosts: a list of host entries; refuses anything that is not a host, naming the entry */
function readSandboxHosts(file: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${file}: sandboxHosts must be a list of hosts`);
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error(`${file}: sandboxHosts entry ${JSON.stringify(raw)} is not a host: must be a string`);
    const entry = raw.trim();
    const problem = entry === "" ? "the name is empty" : sandboxHostProblem(entry);
    if (problem) throw new Error(`${file}: sandboxHosts entry ${JSON.stringify(raw)} is not a host: ${problem}`);
    out.push(entry);
  }
  return out;
}

/**
 * A list of non-empty strings of the configuration, trimmed; undefined when the key is absent.
 * Throws naming the file and key when it is not a list of strings or an entry is empty.
 */
function readStringList(file: string, key: string, value: unknown, check?: (entry: string) => void): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${file}: ${key} must be a list of strings`);
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") throw new Error(`${file}: ${key} must be a list of non-empty strings`);
    const trimmed = entry.trim();
    check?.(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Write .board/config.json (the directory .board/ must exist) */
export function writeBoardConfig(repo: string, config: BoardConfig): void {
  writeFileSync(join(repo, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * The agent of nodes without an agent attribute, and where it was set: --agent, then
 * AGENT_FAB_AGENT, then .board/config.json, then pi (undefined: the built-in default).
 */
export function chooseAgent(flag: string | undefined, env: string | undefined, config: BoardConfig): { agent?: string; from: string } {
  if (flag) return { agent: flag, from: "--agent" };
  if (env) return { agent: env, from: "AGENT_FAB_AGENT" };
  if (config.agent) return { agent: config.agent, from: CONFIG_FILE };
  return { from: "default" };
}

/**
 * A daemon that was already running keeps the agent it started with: say so when this start would
 * pick another one (e.g. after .board/config.json changed). Daemons before 0.9.0 do not tell.
 */
export function agentMismatch(running: string | undefined, wanted: string, from: string): string | undefined {
  if (!running || running === wanted) return undefined;
  const why = from === "default" ? "the default" : `from ${from}`;
  return `The daemon runs with agent ${running}, not ${wanted} (${why}): it keeps the agent it started with. agent-fab stop once no run is active, then agent-fab.`;
}
