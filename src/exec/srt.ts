// Anthropic Sandbox Runtime (`srt`, @anthropic-ai/sandbox-runtime) as a sandbox provider.
// Seatbelt on macOS; Linux is not supported yet (the bubblewrap code may stay for later and its
// tests are behind AGENT_FAB_TEST_SRT_LINUX=1). The host installs `srt` (or names another command
// with AGENT_FAB_SRT); it is not a dependency of agent-fab.
//
// Each run gets a settings file next to its private home, outside anything the run may read or
// write. srt allows reading everywhere by default, so the rules close the person's home, the main
// checkout and other runs' worktrees and private directories, and open single paths again: the
// run's worktree, its private home and TMPDIR, the paths in .git that sandboxGitPaths names, the
// tools it starts and the paths from sandboxRead and the agent backends.

import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { type AllowAllProxy, startAllowAllProxy } from "./all-hosts-proxy.ts";
import { ensureRealDir, removeNoFollow } from "./private-fs.ts";
import { SANDBOX_PROCESS_MARKER, stopMarkedProcesses, stopProcessGroup } from "./process-group.ts";
import { sandboxEnvironment, sandboxTempBase } from "./sandbox-env.ts";
import type { Sandbox, SandboxExit, SandboxGitPaths, SandboxNetworkRules, SandboxProcess, SandboxProvider, SandboxRun, SandboxSpawnOptions } from "./sandbox.ts";

export const SRT_PROVIDER_ID = "srt";
export const SRT_MIN_VERSION = "0.0.84";
const SRT_PACKAGE = "@anthropic-ai/sandbox-runtime";
const SRT_INSTALL = `npm install -g ${SRT_PACKAGE}`;

export interface SrtSettings {
  network: {
    allowedDomains: string[];
    deniedDomains: string[];
    allowUnixSockets?: string[];
    allowAllUnixSockets: boolean;
    allowLocalPorts?: number[];
    allowLocalBinding?: boolean;
    httpProxyPort?: number;
    socksProxyPort?: number;
  };
  filesystem: {
    denyRead: string[];
    allowRead: string[];
    allowWrite: string[];
    denyWrite: string[];
  };
}

export interface SrtBuildOptions {
  /** Host environment (tests); default process.env */
  hostEnv?: NodeJS.ProcessEnv;
  /** Platform (tests); default process.platform */
  platform?: NodeJS.Platform;
  /** Network rules of this agent process; command stages and git get only the run's hosts */
  network?: SandboxNetworkRules;
  /** Run-wide hosts (tests); default the sandbox run's sandboxHosts */
  hosts?: readonly string[];
  /** Port of the external allow-all proxy when the hosts include "*" */
  allHostsProxyPort?: number;
}

function splitHostAndPort(entry: string): { host: string; port?: number } {
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    const host = entry.slice(1, close);
    const rest = entry.slice(close + 1);
    return rest.startsWith(":") ? { host, port: Number(rest.slice(1)) } : { host };
  }
  const colon = entry.lastIndexOf(":");
  if (colon !== -1) return { host: entry.slice(0, colon), port: Number(entry.slice(colon + 1)) };
  return { host: entry };
}

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "0.0.0.0") return true;
  // Only an IPv4 literal can be loopback: "127.example.com" is an ordinary host name.
  return isIP(h) === 4 && h.startsWith("127.");
}

/** A bare loopback entry in sandboxHosts opens binding and reaches every server on this machine */
export function opensLocalBinding(entry: string): boolean {
  const { host, port } = splitHostAndPort(entry);
  return port === undefined && isLoopbackHost(host);
}

/**
 * Why srt cannot enforce these hosts, or undefined when it can: srt's allowlist takes domains with
 * a dot, wildcards below a domain, IP literals and localhost, not a single-label host name. Our
 * loopback entries are handled directly through srt's local ports and binding rules.
 */
export function srtHostsBlocker(hosts: readonly string[]): string | undefined {
  for (const entry of hosts) {
    if (entry === "*") continue;
    const { host } = splitHostAndPort(entry);
    if (isLoopbackHost(host)) continue;
    const bare = host.replace(/^\[|\]$/g, "");
    if (host.startsWith("*.") || isIP(bare) !== 0 || bare.includes(".")) continue;
    return `srt cannot enforce the single-label host ${JSON.stringify(entry)}: its allowlist needs a domain with a dot (e.g. "example.com") or an IP address`;
  }
  return undefined;
}

const SRT_DEBUG_PREFIX = "[SandboxDebug]";
const SRT_DEBUG_MARKER = Buffer.from(SRT_DEBUG_PREFIX, "utf8");

export interface RefusedHost {
  host: string;
  port: number;
}

/** A host and port from one of srt's blocked-connection debug lines */
export function parseSrtBlockedHost(line: string): RefusedHost | undefined {
  const match = /^\[SandboxDebug\] (?:Connection blocked to|HTTP request blocked to) (.+):(\d+)\r?$/.exec(line);
  if (!match) return undefined;
  const rawHost = match[1]!;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const port = Number(match[2]);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

/** Net opening and closing brackets/braces outside JSON strings, to follow a multi-line debug message */
function jsonDepthDelta(text: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
  return depth;
}

/**
 * srt prints its debug lines, including a multi-line settings summary, on standard error mixed with
 * the command's own standard error. Drop srt's lines and pass every other byte through unchanged,
 * also when a line arrives in pieces; each blocked host is reported to `onBlocked`.
 */
export function filterSrtStderr(
  onBlocked?: (host: string, port: number) => void,
  options: { originalCommandLines?: number } = {},
): Transform & { done: Promise<void> } {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let line = Buffer.alloc(0);
  let state: "start" | "normal" | "debug" = "start";
  let inDebugBlock = false;
  let debugBlockDepth = 0;
  let debugBlockLine = Buffer.alloc(0);
  /** Continuation lines of a multi-line [SandboxDebug] message still to drop */
  let discardLines = 0;

  const finishDebugLine = (bytes: Buffer): void => {
    const text = bytes.toString("utf8").replace(/\r?\n$/, "");
    const blocked = parseSrtBlockedHost(text);
    if (blocked) onBlocked?.(blocked.host, blocked.port);
    const payload = text.slice(SRT_DEBUG_PREFIX.length).trimStart();
    if (payload.startsWith("Original command: ")) {
      // srt logs the shell-quoted command one argument per line if an argument has line breaks
      discardLines = options.originalCommandLines ?? 0;
    } else if (payload.startsWith("{")) {
      const depth = jsonDepthDelta(payload);
      if (depth > 0) {
        inDebugBlock = true;
        debugBlockDepth = depth;
        debugBlockLine = Buffer.alloc(0);
      }
    }
  };

  const stream = new Transform({
    transform(chunk: Buffer | string, encoding: BufferEncoding, callback: TransformCallback): void {
      const data = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      let i = 0;
      while (i < data.length) {
        if (discardLines > 0) {
          const newline = data.indexOf(0x0a, i);
          if (newline === -1) {
            i = data.length;
          } else {
            i = newline + 1;
            discardLines--;
          }
          continue;
        }
        if (inDebugBlock) {
          const newline = data.indexOf(0x0a, i);
          const end = newline === -1 ? data.length : newline + 1;
          debugBlockLine = Buffer.concat([debugBlockLine, data.subarray(i, end)]);
          i = end;
          if (newline !== -1) {
            debugBlockDepth += jsonDepthDelta(debugBlockLine.toString("utf8").replace(/\r?\n$/, ""));
            debugBlockLine = Buffer.alloc(0);
            if (debugBlockDepth <= 0) inDebugBlock = false;
          }
          continue;
        }
        if (state === "debug") {
          const newline = data.indexOf(0x0a, i);
          const end = newline === -1 ? data.length : newline + 1;
          line = Buffer.concat([line, data.subarray(i, end)]);
          i = end;
          if (newline !== -1) {
            finishDebugLine(line);
            line = Buffer.alloc(0);
            state = "start";
          }
          continue;
        }
        if (state === "normal") {
          const newline = data.indexOf(0x0a, i);
          if (newline === -1) {
            this.push(data.subarray(i));
            i = data.length;
          } else {
            this.push(data.subarray(i, newline + 1));
            i = newline + 1;
            state = "start";
          }
          continue;
        }
        const newline = data.indexOf(0x0a, i);
        const end = newline === -1 ? data.length : newline + 1;
        line = Buffer.concat([line, data.subarray(i, end)]);
        i = end;
        const isMarkerPrefix = line.length < SRT_DEBUG_MARKER.length && SRT_DEBUG_MARKER.subarray(0, line.length).equals(line);
        if (isMarkerPrefix && newline === -1) continue;
        const startsWithMarker = line.length >= SRT_DEBUG_MARKER.length && line.subarray(0, SRT_DEBUG_MARKER.length).equals(SRT_DEBUG_MARKER);
        if (startsWithMarker) {
          state = "debug";
          if (newline !== -1) {
            finishDebugLine(line);
            line = Buffer.alloc(0);
            state = "start";
          }
          continue;
        }
        this.push(line);
        line = Buffer.alloc(0);
        state = newline === -1 ? "normal" : "start";
      }
      callback();
    },
    flush(callback: TransformCallback): void {
      if (inDebugBlock) {
        debugBlockLine = Buffer.alloc(0);
      } else if (state === "debug") {
        finishDebugLine(line);
      } else if (line.length > 0) {
        this.push(line);
      }
      line = Buffer.alloc(0);
      resolveDone();
      callback();
    },
  });
  return Object.assign(stream, { done });
}

interface ToolManagerLink {
  /** Parts below the run's private home, e.g. [".asdf"] */
  rel: string[];
  hostDir: string;
}

interface PreparedRun {
  run: SandboxRun;
  worktree: string;
  repo?: string;
  home: string;
  tmpdir: string;
  /** Folder of the per-process settings files; outside what the run can read or write */
  settingsDir: string;
  syntheticRoot?: string;
}

function srtCommand(hostEnv: NodeJS.ProcessEnv = process.env): string {
  return hostEnv.AGENT_FAB_SRT || "srt";
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command on PATH (or a path with a slash) without a shell */
export function findExecutable(command: string, pathEnv: string = process.env.PATH ?? "", cwd: string = process.cwd()): string | undefined {
  if (!command) return undefined;
  if (command.includes("/") || isAbsolute(command)) {
    const path = isAbsolute(command) ? command : resolve(cwd, command);
    return isExecutableFile(path) ? path : undefined;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const path = join(dir, command);
    if (isExecutableFile(path)) return path;
  }
  return undefined;
}

export function parseSrtVersion(text: string): [number, number, number] | undefined {
  const match = /(?:^|[\s(])v?(\d+)\.(\d+)\.(\d+)/m.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function isSupportedSrtVersion(version: readonly number[]): boolean {
  const [major, minor, patch] = version;
  const [needMajor, needMinor, needPatch] = SRT_MIN_VERSION.split(".").map(Number) as [number, number, number];
  if (major === undefined || minor === undefined || patch === undefined) return false;
  if (major !== needMajor) return major > needMajor;
  if (minor !== needMinor) return minor > needMinor;
  return patch >= needPatch;
}

/** Why srt cannot be used here; undefined when it can. Names what to install. */
export async function srtUnavailable(options: { hostEnv?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<string | undefined> {
  const hostEnv = options.hostEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return 'srt is not supported on Windows; use "sandbox": "none".';
  if (platform === "linux" && hostEnv.AGENT_FAB_TEST_SRT_LINUX !== "1") {
    return 'srt is not supported on Linux yet; use "sandbox": "none".';
  }
  const command = srtCommand(hostEnv);
  const pathEnv = hostEnv.PATH ?? "";
  const exe = findExecutable(command, pathEnv);
  if (!exe) {
    return `srt was not found (${command}). agent-fab needs ${SRT_PACKAGE} ${SRT_MIN_VERSION} or newer: ${SRT_INSTALL} (or name its command with AGENT_FAB_SRT).`;
  }
  const invocation = invocationOf(exe);
  const run = spawnSync(invocation.command, [...invocation.prefix, "--version"], { encoding: "utf8", env: hostEnv, timeout: 10_000 });
  if (run.error) {
    return `srt (${command}) could not be run: ${run.error.message}. agent-fab needs ${SRT_PACKAGE} ${SRT_MIN_VERSION} or newer: ${SRT_INSTALL}.`;
  }
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim();
  if (run.status !== 0) {
    return `srt (${command}) --version failed${output ? `: ${output}` : ` with exit ${run.status ?? "?"}`}. agent-fab needs ${SRT_PACKAGE} ${SRT_MIN_VERSION} or newer: ${SRT_INSTALL}.`;
  }
  const version = parseSrtVersion(output);
  if (!version) {
    return `Could not read the version of srt (${command})${output ? `: ${output}` : ""}. agent-fab needs ${SRT_PACKAGE} ${SRT_MIN_VERSION} or newer: ${SRT_INSTALL}.`;
  }
  if (!isSupportedSrtVersion(version)) {
    return `srt ${version.join(".")} is too old: agent-fab needs ${SRT_PACKAGE} ${SRT_MIN_VERSION} or newer. ${SRT_INSTALL}, then try again.`;
  }
  if (platform === "linux") {
    const missing = ["bwrap", "socat", "rg"].filter((name) => !findExecutable(name, pathEnv));
    if (missing.length > 0) {
      const what = missing
        .map((name) => {
          if (name === "bwrap") return "bubblewrap (bwrap; e.g. apt install bubblewrap or dnf install bubblewrap)";
          if (name === "socat") return "socat (e.g. apt install socat or dnf install socat)";
          return "ripgrep (rg; e.g. apt install ripgrep or dnf install ripgrep)";
        })
        .join(", ");
      return `srt on Linux needs ${missing.join(", ")}: install ${what}, then try again.`;
    }
  }
  return undefined;
}

function pathSpellings(path: string): string[] {
  const raw = resolve(path);
  try {
    const real = realpathSync(raw);
    return real === raw ? [raw] : [raw, real];
  } catch {
    return [raw];
  }
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

/** Replace glob special characters of a literal name by '?', which matches the same characters in an srt glob */
function globName(name: string): string {
  return name.replace(/[\\*?[\]{}]/g, "?");
}

/** Every worktree registered in the repository (main checkout and linked worktrees) */
function repositoryWorktrees(repo: string | undefined): string[] {
  if (!repo) return [];
  try {
    const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
    const paths: string[] = [];
    for (const line of listing.split("\n")) {
      if (line.startsWith("worktree ")) paths.push(resolve(line.slice("worktree ".length).trim()));
    }
    return paths;
  } catch {
    return [];
  }
}

function absoluteFromHome(value: string, home: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(home, value);
}

function hostHomes(hostEnv: NodeJS.ProcessEnv): string[] {
  const raw = hostEnv.HOME || homedir();
  const homes = new Set<string>(pathSpellings(raw));
  try {
    for (const p of pathSpellings(homedir())) homes.add(p);
  } catch {
    // homedir can throw without a home
  }
  return [...homes];
}

function entriesOf(dir: string, ...exclude: string[]): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => !exclude.includes(name))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function isSharedDir(dir: string, homes: readonly string[]): boolean {
  const resolved = resolve(dir);
  const shared = ["", ".local", ".local/bin", ".local/share", ".local/lib", ".local/state", ".config", ".cache", ".npm", "bin"];
  for (const home of homes) {
    for (const rel of shared) {
      if (resolved === (rel ? join(home, rel) : home)) return true;
    }
  }
  return false;
}

/** Add a path the sandbox may read, unless it lies in a closed tree */
function addToolRead(read: Set<string>, path: string, isBlocked: (path: string) => boolean): void {
  if (!isBlocked(path)) read.add(path);
}

/**
 * Add what a tool needs to run when it lies in the person's home: its node_modules dependency
 * tree, and — for fixed commands — the tool's folder (never a shared folder such as ~/.local).
 * PATH-discovered executables open only the executable itself and its dependency tree.
 */
function addToolPath(
  file: string,
  homes: readonly string[],
  read: Set<string>,
  isBlocked: (path: string) => boolean,
  openFolder: boolean,
): void {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return;
  }
  if (isBlocked(resolve(file)) || isBlocked(real)) return;
  for (const p of unique([resolve(file), real])) {
    if (!homes.some((home) => p === home || p.startsWith(`${home}${sep}`))) continue;
    const segments = p.split(sep);
    const moduleDirs: number[] = [];
    for (let i = 0; i < segments.length; i++) if (segments[i] === "node_modules") moduleDirs.push(i);
    if (moduleDirs.length > 0) {
      // the tool's dependency tree: every node_modules on its path, so hoisted siblings
      // (e.g. ~/.local/lib/node_modules/pi-dep for ~/.local/lib/node_modules/pi) are readable,
      // without opening ~/.local or ~/.local/share itself
      for (const at of moduleDirs) addToolRead(read, segments.slice(0, at + 1).join(sep), isBlocked);
      continue;
    }
    if (!openFolder) {
      addToolRead(read, p, isBlocked);
      continue;
    }
    const dir = dirname(p);
    const folder = basename(dir) === "bin" ? dirname(dir) : dir;
    if (isSharedDir(folder, homes)) addToolRead(read, p, isBlocked);
    else if (!isBlocked(folder)) read.add(folder);
    else addToolRead(read, p, isBlocked);
  }
}

/** Add executables found in PATH folders inside the person's home, without opening a shared folder or their parent */
function addHomePathExecutables(pathEnv: string, homes: readonly string[], read: Set<string>, isBlocked: (path: string) => boolean): void {
  const seen = new Set<string>();
  for (const rawDir of pathEnv.split(delimiter)) {
    if (!rawDir) continue;
    for (const dir of pathSpellings(rawDir)) {
      if (seen.has(dir)) continue;
      if (!homes.some((home) => dir === home || dir.startsWith(`${home}${sep}`))) continue;
      seen.add(dir);
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        const file = join(dir, entry.name);
        if (isExecutableFile(file)) addToolPath(file, homes, read, isBlocked, false);
      }
    }
  }
}

function collectToolReadPaths(
  hostEnv: NodeJS.ProcessEnv,
  homes: readonly string[],
  extraCommands: readonly string[] = [],
  isBlocked: (path: string) => boolean = () => false,
): { read: string[]; managers: ToolManagerLink[] } {
  const read = new Set<string>();
  const pathEnv = hostEnv.PATH ?? "";
  const commands = new Set<string>(["node", "npm", "npx", "git", "pi", "opencode", "srt", "bun", "sh", "bash", "python3"]);
  for (const name of ["PI", "OPENCODE", "SRT"]) {
    const value = hostEnv[`AGENT_FAB_${name}`];
    if (value && value.trim()) commands.add(value);
  }
  for (const command of extraCommands) {
    if (command && command.trim()) commands.add(command);
  }
  for (const command of commands) {
    const found = findExecutable(command, pathEnv);
    if (found) addToolPath(found, homes, read, isBlocked, true);
  }
  addHomePathExecutables(pathEnv, homes, read, isBlocked);
  addToolPath(process.execPath, homes, read, isBlocked, true);

  const primary = homes.find((home) => home === resolve(hostEnv.HOME || homedir())) ?? homes[0];
  const managers: ToolManagerLink[] = [];
  if (primary) {
    const xdgData = hostEnv.XDG_DATA_HOME ? absoluteFromHome(hostEnv.XDG_DATA_HOME, primary) : join(primary, ".local", "share");
    const xdgConfig = hostEnv.XDG_CONFIG_HOME ? absoluteFromHome(hostEnv.XDG_CONFIG_HOME, primary) : join(primary, ".config");
    const candidates: ToolManagerLink[] = [
      { rel: [".asdf"], hostDir: hostEnv.ASDF_DATA_DIR ? absoluteFromHome(hostEnv.ASDF_DATA_DIR, primary) : join(primary, ".asdf") },
      { rel: [".local", "share", "mise"], hostDir: hostEnv.MISE_DATA_DIR ? absoluteFromHome(hostEnv.MISE_DATA_DIR, primary) : join(xdgData, "mise") },
      { rel: [".config", "mise"], hostDir: hostEnv.MISE_CONFIG_DIR ? absoluteFromHome(hostEnv.MISE_CONFIG_DIR, primary) : join(xdgConfig, "mise") },
      { rel: [".local", "share", "vite-plus"], hostDir: join(primary, ".local", "share", "vite-plus") },
      { rel: [".local", "share", "vite-plus"], hostDir: join(xdgData, "vite-plus") },
    ];
    for (const candidate of candidates) {
      try {
        if (!statSync(candidate.hostDir).isDirectory()) continue;
      } catch {
        continue;
      }
      managers.push(candidate);
      for (const p of pathSpellings(candidate.hostDir)) addToolRead(read, p, isBlocked);
    }
  }
  return { read: [...read], managers };
}

/** Create links in the private home so version managers looking through HOME/XDG_DATA_HOME find host data */
function linkToolManagers(home: string, managers: readonly ToolManagerLink[]): void {
  for (const manager of managers) {
    try {
      const parent = ensureRealDir(home, ...manager.rel.slice(0, -1));
      const target = join(parent, manager.rel.at(-1)!);
      try {
        lstatSync(target);
        removeNoFollow(target);
      } catch {
        // not there yet
      }
      symlinkSync(manager.hostDir, target, "dir");
    } catch {
      // a version manager link must never keep a run from starting
    }
  }
}

/**
 * On Linux bubblewrap refuses a denyWrite path that does not exist, and config.worktree is often
 * absent; create it empty before the sandbox starts.
 */
export function ensureSrtGitPaths(git: SandboxGitPaths, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "linux") return;
  for (const path of git.readOnly) {
    if (basename(path) !== "config.worktree") continue;
    try {
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "");
      }
    } catch {
      // srt reports a missing path itself; opening must not fail here
    }
  }
}

function prepareRun(run: SandboxRun): PreparedRun {
  const worktree = resolve(run.worktree);
  const repo = run.repo ? resolve(run.repo) : undefined;
  let home: string;
  let tmpdir: string;
  let settingsDir: string;
  let syntheticRoot: string | undefined;
  if (run.home && run.tmpdir) {
    home = resolve(run.home);
    tmpdir = resolve(run.tmpdir);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(tmpdir, { recursive: true, mode: 0o700 });
    settingsDir = join(dirname(home), "srt-settings");
  } else {
    syntheticRoot = mkdtempSync(join(sandboxTempBase(), "agent-fab-srt-"));
    home = join(syntheticRoot, "home");
    tmpdir = join(syntheticRoot, "tmp");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(tmpdir, { recursive: true, mode: 0o700 });
    settingsDir = join(syntheticRoot, "srt-settings");
  }
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  return { run, worktree, ...(repo ? { repo } : {}), home, tmpdir, settingsDir, ...(syntheticRoot ? { syntheticRoot } : {}) };
}

interface BuiltSettings {
  settings: SrtSettings;
  managers: ToolManagerLink[];
}

export function buildSrtSettings(prepared: PreparedRun, options: SrtBuildOptions = {}): BuiltSettings {
  const hostEnv = options.hostEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const homes = hostHomes(hostEnv);
  const run = prepared.run;
  const denyRead = new Set<string>();
  const allowRead = new Set<string>();
  const allowWrite = new Set<string>();
  const denyWrite = new Set<string>();
  const add = (set: Set<string>, path: string) => {
    for (const spelling of pathSpellings(path)) set.add(spelling);
  };
  const git = run.git;
  // Trees closed for reads (other than the home, where tools are opened selectively below).
  // Tool discovery must never add a path inside one of them and override denyRead.
  const closedReadRoots = new Set<string>();
  const closedReadPrefixes = new Set<string>();
  const addClosedRoot = (path: string) => {
    for (const spelling of pathSpellings(path)) closedReadRoots.add(spelling);
  };

  // The person's home is closed; only what is opened below is readable again.
  for (const home of homes) denyRead.add(home);

  // The main checkout is closed except its .git; also close the main checkout when agent-fab
  // itself runs from a linked worktree, and other runs' worktrees next to either checkout.
  const checkouts: string[] = [];
  for (const path of [prepared.repo, git?.mainWorktree]) {
    if (!path) continue;
    const resolved = resolve(path);
    if (checkouts.includes(resolved)) continue;
    checkouts.push(resolved);
    add(denyRead, resolved);
    addClosedRoot(resolved);
  }
  if (checkouts.length > 0) {
    const repoNames = unique(checkouts.map((path) => basename(path)));
    const parents = new Set<string>();
    for (const path of [...checkouts, prepared.worktree]) {
      for (const spelling of pathSpellings(dirname(path))) parents.add(spelling);
    }
    for (const parent of parents) {
      for (const name of repoNames) {
        denyRead.add(join(parent, `${globName(name)}-run-*`));
        closedReadPrefixes.add(join(parent, `${name}-run-`));
      }
    }
  }

  // Close every other worktree registered in the repository as a literal path: runs may live in
  // another worktree directory, and the list is worked out again when a process starts.
  for (const path of repositoryWorktrees(prepared.repo ?? git?.mainWorktree)) {
    const resolved = resolve(path);
    if (resolved === prepared.worktree) continue;
    add(denyRead, resolved);
    addClosedRoot(resolved);
  }

  // Other runs' private temporary directories (under /tmp or XDG_RUNTIME_DIR) are closed.
  if (basename(prepared.tmpdir).startsWith("af-")) {
    for (const parent of pathSpellings(dirname(prepared.tmpdir))) {
      denyRead.add(join(parent, "af-*"));
      closedReadPrefixes.add(join(parent, "af-"));
    }
  }

  // The per-process settings files and, for a synthetic contract-test run, its folder stay out of reach.
  add(denyRead, prepared.settingsDir);
  addClosedRoot(prepared.settingsDir);
  add(denyWrite, prepared.settingsDir);
  if (prepared.syntheticRoot) {
    add(denyRead, prepared.syntheticRoot);
    addClosedRoot(prepared.syntheticRoot);
  }

  // srt always opens /tmp/claude for every sandbox; this run uses its own TMPDIR instead.
  for (const path of ["/tmp/claude", "/private/tmp/claude"]) {
    denyRead.add(path);
    denyWrite.add(path);
    closedReadRoots.add(path);
  }

  const isBlockedForTools = (path: string): boolean => {
    for (const spelling of pathSpellings(path)) {
      const resolved = resolve(spelling);
      for (const root of closedReadRoots) {
        if (resolved === root || resolved.startsWith(`${root}${sep}`)) return true;
      }
      for (const prefix of closedReadPrefixes) {
        if (resolved.startsWith(prefix)) return true;
      }
    }
    return false;
  };

  // Worktree, private home and temporary directory are writable and readable.
  add(allowWrite, prepared.worktree);
  add(allowWrite, prepared.home);
  add(allowWrite, prepared.tmpdir);

  // The few paths in .git a commit needs; the rest of .git stays read-only.
  if (git) {
    for (const path of git.write) add(allowWrite, path);
    for (const path of git.readOnly) add(denyWrite, path);
    ensureSrtGitPaths(git, platform);
  }

  // Writing paths are readable as well (allowRead wins over denyRead).
  for (const path of allowWrite) allowRead.add(path);

  if (git) {
    if (platform === "darwin") {
      add(allowRead, git.dir);
    } else {
      // bubblewrap: a folder in allowRead covers writable folders in it, so .git is opened entry by entry
      for (const path of entriesOf(git.dir, "objects", "refs", "logs", "worktrees")) add(allowRead, path);
      for (const path of entriesOf(join(git.dir, "refs"), "heads")) add(allowRead, path);
      for (const path of entriesOf(join(git.dir, "refs", "heads"), "run")) add(allowRead, path);
    }
  }

  // Host paths named in sandboxRead and by the agent backends.
  for (const path of run.sandboxRead ?? []) {
    if (!path) continue;
    add(allowRead, isAbsolute(path) ? path : resolve(prepared.repo ?? prepared.worktree, path));
  }

  // The tools the run starts (including the commands of its agent backends) and version manager
  // data in the person's home.
  const tools = collectToolReadPaths(hostEnv, homes, run.sandboxTools ?? [], isBlockedForTools);
  for (const path of tools.read) add(allowRead, path);

  const network = options.network;
  const runHosts = options.hosts ?? run.sandboxHosts ?? [];
  const allHosts = runHosts.includes("*");
  const allowedHosts = new Set<string>(allHosts ? [] : (network?.hosts ?? []));
  const localPorts = new Set<number>(network?.localPorts ?? []);
  let allowLocalBinding = network?.allowLocalBinding === true;
  if (allHosts) {
    // `*` allows every host: srt's allowlist has no "all", so an external proxy that forwards
    // every destination stands in for srt's proxy, and loopback is opened directly.
    allowLocalBinding = true;
  } else {
    for (const entry of runHosts) {
      const { host, port } = splitHostAndPort(entry);
      if (isLoopbackHost(host)) {
        if (port !== undefined && Number.isInteger(port) && port > 0) localPorts.add(port);
        else allowLocalBinding = true;
      } else {
        allowedHosts.add(entry);
      }
    }
  }
  const ports = unique([...localPorts]).filter((port) => Number.isInteger(port) && port > 0);
  const settings: SrtSettings = {
    network: {
      allowedDomains: unique([...allowedHosts]),
      deniedDomains: [],
      // macOS allows Unix sockets only in the run's temporary folder; Linux blocks them altogether
      ...(platform === "darwin" ? { allowUnixSockets: [prepared.tmpdir] } : {}),
      allowAllUnixSockets: false,
      ...(ports.length > 0 ? { allowLocalPorts: ports } : {}),
      ...(allowLocalBinding ? { allowLocalBinding: true } : {}),
      ...(allHosts && options.allHostsProxyPort !== undefined
        ? { httpProxyPort: options.allHostsProxyPort, socksProxyPort: options.allHostsProxyPort }
        : {}),
    },
    filesystem: {
      denyRead: unique(denyRead),
      allowRead: unique(allowRead),
      allowWrite: unique(allowWrite),
      denyWrite: unique(denyWrite),
    },
  };
  return { settings, managers: tools.managers };
}

function writeSettings(path: string, settings: SrtSettings): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

interface SrtProcess extends SandboxProcess {
  /** End only the process group; stopAll finds marked processes and process-tree descendants together */
  stopGroup(): Promise<void>;
}

function wrapSrtChild(child: ChildProcess, marker?: string, onEnded?: () => void, stderr?: NodeJS.ReadableStream, filterDone?: Promise<void>, graceMs?: number): SrtProcess {
  let spawnError: Error | undefined;
  let stopping = false;
  let settledStart = false;
  let resolveStarted: (result: { error?: Error }) => void = () => {};
  const started = new Promise<{ error?: Error }>((resolve) => {
    resolveStarted = (result) => {
      if (settledStart) return;
      settledStart = true;
      resolve(result);
    };
  });
  const normalize = (result: SandboxExit): SandboxExit => {
    // srt exits 0 on SIGTERM; a stopped process is not a successful one
    if (stopping && !spawnError && result.code === 0 && !result.signal) return { code: null, signal: "SIGTERM" };
    return result;
  };
  child.once("spawn", () => resolveStarted({}));
  let settledExit = false;
  let resolveExited: (result: SandboxExit) => void = () => {};
  const exited = new Promise<SandboxExit>((resolve) => {
    resolveExited = (result) => {
      if (settledExit) return;
      settledExit = true;
      resolve(result);
    };
  });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    onEnded?.();
  };
  child.once("error", (error) => {
    spawnError = error;
    end();
    resolveStarted({ error });
    resolveExited({ code: null, signal: null, error });
  });
  child.once("exit", (code, signal) => {
    end();
    resolveExited(normalize({ code, signal }));
  });
  const exit = new Promise<SandboxExit>((resolve) => {
    child.once("close", (code, signal) => {
      end();
      const result = { code, signal, ...(spawnError ? { error: spawnError } : {}) };
      if (filterDone) void filterDone.then(() => resolve(normalize(result)), () => resolve(normalize(result)));
      else resolve(normalize(result));
    });
  });
  return {
    stdin: child.stdin ?? null,
    stdout: child.stdout!,
    stderr: stderr ?? child.stderr!,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    started,
    exited,
    exit,
    stop: async () => {
      stopping = true;
      await stopProcessGroup(child, marker, graceMs);
    },
    stopGroup: async () => {
      stopping = true;
      await stopProcessGroup(child, undefined, graceMs);
    },
  };
}

interface OpenedRun {
  settingsDir: string;
  syntheticRoot?: string;
  closeProxy?: () => Promise<void>;
}

const opened = new Map<string, OpenedRun>();

export function createSrtSandboxProvider(): SandboxProvider {
  return {
    id: SRT_PROVIDER_ID,
    unavailable: () => srtUnavailable(),
    // srt enforces host, host:port, wildcards and "*" (through the allow-all proxy), except
    // single-label host names its allowlist cannot express
    hostsBlocker: srtHostsBlocker,
    async open(run): Promise<Sandbox> {
      const prepared = prepareRun(run);
      let proxy: AllowAllProxy | undefined;
      if ((run.sandboxHosts ?? []).includes("*")) {
        proxy = await startAllowAllProxy();
      }
      const closeProxy = proxy ? () => proxy!.close() : undefined;
      try {
        const { managers } = buildSrtSettings(prepared, proxy ? { allHostsProxyPort: proxy.port } : {});
        linkToolManagers(prepared.home, managers);
        opened.set(run.id, {
          settingsDir: prepared.settingsDir,
          ...(prepared.syntheticRoot ? { syntheticRoot: prepared.syntheticRoot } : {}),
          ...(closeProxy ? { closeProxy } : {}),
        });
      } catch (err) {
        await closeProxy?.().catch(() => {});
        throw err;
      }
      const command = srtCommand();
      const executable = findExecutable(command, process.env.PATH ?? "") ?? command;
      const invocation = invocationOf(executable);
      const { home, tmpdir, worktree, settingsDir } = prepared;
      const killGraceMs = run.killGraceMs;
      const processes = new Set<SrtProcess>();
      const markers = new Set<string>();
      let stopped = false;
      let sequence = 0;
      return {
        cwd: worktree,
        home,
        tmpdir,
        spawn(spawnCommand: string, args: string[], options: SandboxSpawnOptions = {}): SandboxProcess {
          if (stopped) throw new Error("The sandbox was stopped");
          // Each process has a settings file of its own, so different rules (agent hosts, closed checks)
          // cannot mix while srt reads them; command stages and git get no agent network rules.
          const agentNetwork = options.agent ? run.agentNetworks?.[options.agent] : undefined;
          // work out the registered worktrees again for every process, so runs started meanwhile are closed
          const settings = buildSrtSettings(prepared, {
            network: agentNetwork,
            ...(proxy ? { allHostsProxyPort: proxy.port } : {}),
          }).settings;
          const settingsPath = join(settingsDir, `srt-settings-${process.pid}-${++sequence}-${randomBytes(4).toString("hex")}.json`);
          writeSettings(settingsPath, settings);
          const removeSettings = () => {
            try {
              unlinkSync(settingsPath);
            } catch {
              // already removed or never written
            }
          };
          // one marker per spawned process: stopping one process must not touch another of the same sandbox
          const marker = randomBytes(12).toString("hex");
          markers.add(marker);
          const env = {
            ...sandboxEnvironment({ home, tmpdir, names: run.sandboxEnv ?? [], env: options.env, host: process.env }),
            // srt sets TMPDIR itself from CLAUDE_CODE_TMPDIR (else /tmp/claude, shared by all sandboxes)
            CLAUDE_CODE_TMPDIR: tmpdir,
            CLAUDE_TMPDIR: tmpdir,
            [SANDBOX_PROCESS_MARKER]: marker,
          };
          let child: ChildProcess;
          try {
            child = spawn(
              invocation.command,
              [
                ...invocation.prefix,
                "--debug",
                "--settings",
                settingsPath,
                "--",
                // srt sets NO_PROXY itself (with all private networks) after the environment it gets;
                // setting it inside makes clients in the local network go through srt's proxy.
                "env",
                "NO_PROXY=localhost,127.0.0.1,::1",
                "no_proxy=localhost,127.0.0.1,::1",
                spawnCommand,
                ...args,
              ],
              {
                cwd: worktree,
                env,
                stdio: [options.stdin === "none" ? "ignore" : "pipe", "pipe", "pipe"],
                detached: true,
              },
            );
          } catch (err) {
            removeSettings();
            throw err;
          }
          const originalCommandLines = ["env", "NO_PROXY=localhost,127.0.0.1,::1", "no_proxy=localhost,127.0.0.1,::1", spawnCommand, ...args].reduce(
            (count, arg) => count + (arg.match(/\n/g)?.length ?? 0),
            0,
          );
          const stderrFilter = filterSrtStderr(options.onRefusedHost, { originalCommandLines });
          child.stderr!.pipe(stderrFilter);
          const proc = wrapSrtChild(child, marker, removeSettings, stderrFilter, stderrFilter.done, killGraceMs);
          processes.add(proc);
          const gone = proc.exited ?? proc.exit;
          void gone.then(() => processes.delete(proc), () => processes.delete(proc));
          void proc.exit.then(() => processes.delete(proc), () => processes.delete(proc));
          return proc;
        },
        async stopAll() {
          stopped = true;
          const list = [...processes];
          const roots = list.map((proc) => proc.pid).filter((pid): pid is number => pid !== undefined);
          // look and track marked processes and the live processes' tree descendants before the
          // process groups are signalled, so a reparented tool with an emptied environment is seen
          const markerStopping = stopMarkedProcesses([...markers], roots, killGraceMs);
          await Promise.all([
            markerStopping.catch(() => {}),
            ...list.map((proc) => proc.stopGroup().catch(() => {})),
          ]);
          // wait for the processes themselves, not for streams a surviving hidden descendant may keep open
          await Promise.all(list.map((proc) => (proc.exited ?? proc.exit).catch(() => {})));
          await closeProxy?.().catch(() => {});
        },
      };
    },
    async remove(run): Promise<void> {
      const entry = opened.get(run.id);
      opened.delete(run.id);
      if (!entry) return;
      await entry.closeProxy?.().catch(() => {});
      try {
        removeNoFollow(entry.settingsDir);
      } catch {
        // already gone
      }
      if (entry.syntheticRoot) {
        try {
          removeNoFollow(entry.syntheticRoot);
        } catch {
          // best effort for a synthetic run that failed in an odd way
        }
      }
    },
  };
}

/** The srt provider: every process of a run works under Anthropic's Sandbox Runtime */
function invocationOf(executable: string): { command: string; prefix: string[] } {
  // srt is a Node CLI with `#!/usr/bin/env node`: run it with the daemon's Node, never a
  // different node that might come first on a modified PATH (a test's fake tool, for example).
  try {
    const first = readFileSync(executable, "utf8").split("\n", 1)[0] ?? "";
    if (/^#!.*\bnode(?:\s|$)/.test(first)) return { command: process.execPath, prefix: [executable] };
  } catch {
    // not a readable script (a binary, or vanished after the availability check)
  }
  return { command: executable, prefix: [] };
}

/** The srt provider: every process of a run works under Anthropic's Sandbox Runtime */
export const srtProvider: SandboxProvider = createSrtSandboxProvider();
