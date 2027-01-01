// What the built-in agents need from the person's home in a sandboxed run: their settings, providers,
// plugins and extensions apply, while the agent can write its own settings copy and its sessions
// survive a restart. Each backend prepares its part of the run's private home.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lexer, walkTokens } from "marked";
import type { ModelRef } from "../workflow/models.ts";
import { copyTree, inside } from "./copy-tree.ts";
import { ensureRealDir, removeNoFollow } from "./private-fs.ts";
import { isLoopbackHost } from "./sandbox-hosts.ts";
import type { SandboxNetworkRules } from "./sandbox.ts";

/** npm package of the Claude Code ACP adapter; the person installs it, it is not a dependency */
export const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";

export interface AgentSandboxContext {
  /** The run's private home */
  home: string;
  /** Host environment (tests); default process.env */
  hostEnv?: NodeJS.ProcessEnv;
  /** The person's home (tests); default hostEnv.HOME, else homedir() */
  hostHome?: string;
}

export function hostEnvOf(ctx: AgentSandboxContext): NodeJS.ProcessEnv {
  return ctx.hostEnv ?? process.env;
}

export function hostHomeOf(ctx: AgentSandboxContext): string {
  const env = hostEnvOf(ctx);
  if (ctx.hostHome) return ctx.hostHome;
  if (env.HOME) return env.HOME;
  return homedir();
}

/** A folder of the person's: the one the variable names, else the usual one in their home */
function hostDir(ctx: AgentSandboxContext, variable: string, ...usual: string[]): string {
  const named = hostEnvOf(ctx)[variable];
  return named ? resolve(hostHomeOf(ctx), named) : join(hostHomeOf(ctx), ...usual);
}

/** Where the person's opencode keeps the plugins it installed from npm */
const opencodePackagesSource = (ctx: AgentSandboxContext): string => join(hostDir(ctx, "XDG_CACHE_HOME", ".cache"), "opencode", "npm");

/** The person's opencode settings folder */
export function opencodeConfigSource(ctx: AgentSandboxContext): string {
  return join(hostDir(ctx, "XDG_CONFIG_HOME", ".config"), "opencode");
}

/** The person's opencode login file */
export function opencodeAuthSource(ctx: AgentSandboxContext): string {
  return join(hostDir(ctx, "XDG_DATA_HOME", ".local", "share"), "opencode", "auth.json");
}

/** The private home's opencode settings folder (writable by the run) */
export function opencodeConfigDirForHome(home: string): string {
  return join(home, ".config", "opencode");
}

/** The person's Claude settings folder */
export function claudeConfigSource(ctx: AgentSandboxContext): string {
  return hostDir(ctx, "CLAUDE_CONFIG_DIR", ".claude");
}

/**
 * Claude Code settings that change how Claude works and answers, need no program and hold no
 * secret. Everything not on this list stays out of a sandbox, including settings Claude
 * Code adds later until someone puts them on the list. Names are from the settings reference:
 * https://code.claude.com/docs/en/settings-reference
 * Left out on purpose: autoMemoryDirectory (a host path that is not in the sandbox) and
 * modelOverrides (IDs of other providers, while the sandbox only reaches api.anthropic.com).
 */
const CLAUDE_SETTINGS_ALLOWLIST: ReadonlySet<string> = new Set([
  "advisorModel",
  "alwaysThinkingEnabled",
  "attribution",
  "autoCompactEnabled",
  "autoCompactWindow",
  "autoMemoryEnabled",
  "autoMode",
  "availableModels",
  "bashOutputMaxChars",
  "claudeMdExcludes",
  "disableAutoMode",
  "effortLevel",
  "enforceAvailableModels",
  "fallbackModel",
  "fastMode",
  "fastModePerSessionOptIn",
  "fileCheckpointingEnabled",
  "idleCompaction",
  "includeCoAuthoredBy",
  "includeGitInstructions",
  "language",
  "maxEffortLevel",
  "model",
  "modelSettings",
  "outputStyle",
  "permissions",
  "precomputeCompactionEnabled",
  "promptCacheTtl",
  "showThinkingSummaries",
  "skillListingBudgetFraction",
  "skillListingMaxDescChars",
  "subagentPromptCacheTtl",
  "switchModelsOnFlag",
  "ultracode",
  "useAutoModeDuringPlan",
]);

/** The person's pi agent folder */
export function piAgentSource(ctx: AgentSandboxContext): string {
  return hostDir(ctx, "PI_CODING_AGENT_DIR", ".pi", "agent");
}

/** The run's pi agent folder, with copies of the settings files and subfolders */
export function piAgentDir(home: string): string {
  return join(home, "pi-agent");
}

/** The run's pi sessions folder, kept across a restart */
export function piSessionsDir(home: string): string {
  return join(home, "sessions");
}

/** Files of the person's opencode settings folder that opencode itself knows */
const OPENCODE_SETTINGS_NAMES = ["AGENTS.md", "config.json", "config.jsonc", "opencode.json", "opencode.jsonc"];
/** Subfolders opencode itself defines (resources and installed packages) */
const OPENCODE_CONFIG_DIRS = [
  "agent",
  "agents",
  "command",
  "commands",
  "mode",
  "modes",
  "node_modules",
  "plugin",
  "plugins",
  "skill",
  "skills",
  "theme",
  "themes",
  "tool",
  "tools",
];

/** Files of the person's pi agent folder that pi itself knows */
const PI_AGENT_SETTINGS_NAMES = [
  "AGENTS.MD",
  "AGENTS.md",
  "AGENTS.override.md",
  "APPEND_SYSTEM.md",
  "CLAUDE.MD",
  "CLAUDE.md",
  "SYSTEM.md",
  "auth.json",
  "keybindings.json",
  "mcp.json",
  "models-store.json",
  "models.json",
  "settings.json",
  "trust.json",
];
/** Subfolders pi itself defines (resources and installed packages); `bin` has its tools for macOS */
const PI_AGENT_DIRS = ["agents", "commands", "extensions", "git", "node_modules", "npm", "prompts", "skills", "themes", "tools"];

/** What a preparation has to say in the run's log, once */
type Log = (message: string) => void;

/** Copy one known settings file from a settings folder, skipping a missing path or a non-file */
function copyKnownFile(source: string, parent: string, name: string): boolean {
  try {
    const real = realpathSync(join(source, name));
    if (!statSync(real).isFile()) return false;
    const to = join(parent, name);
    removeNoFollow(to);
    copyFileSync(real, to);
    return true;
  } catch {
    return false; // not there, or a broken link
  }
}

/** Copy one folder of the person's settings, if it is there; `what` names it in the run's log */
async function copyKnownDir(from: string, to: string, what: string, log?: Log): Promise<boolean> {
  if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) return false;
  removeNoFollow(to);
  const { foreign, keyFiles, unreadable, tooLarge } = await copyTree(from, to);
  if (tooLarge) {
    removeNoFollow(to);
    log?.(`Sandbox: ${what} stays out of the sandbox: it is too large`);
    return false;
  }
  for (const [kind, names] of [["programs for macOS", foreign], ["files made for keys", keyFiles], ["files that cannot be read", unreadable]] as const) {
    const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
    if (names.length > 0) log?.(`Sandbox: ${kind} stay out of the sandbox: ${names.slice(0, 5).join(", ")}${more} in ${what}`);
  }
  return true;
}

/** `~` at the start of a path in the settings */
const expandHome = (path: string, home: string): string => (path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path);

/** The path of a file:// address; one that names none leads nowhere */
function pathOfAddress(address: string): string {
  try {
    return fileURLToPath(address);
  } catch {
    return address;
  }
}

/**
 * A path in the person's settings, as its copy names it: relative to the settings folder, where it is
 * copied too if it is not in one of the known subfolders. undefined for one that stays out, which the
 * log says; `what` names it there.
 */
async function bringPath(ctx: AgentSandboxContext, path: string, source: string, dest: string, what: string, log?: Log): Promise<string | undefined> {
  const staysOut = (why: string) => void log?.(`Sandbox: ${what} stays out of the sandbox: ${why}`);
  const from = resolve(source, path.startsWith("file://") ? pathOfAddress(path) : expandHome(path, hostHomeOf(ctx)));
  if (from === source || !inside(source, from)) return staysOut(`it is not in the settings folder ${source}`);
  const inFolder = relative(source, from);
  const to = join(dest, inFolder);
  if (!existsSync(to)) {
    if (!existsSync(from)) return staysOut("it is not there");
    mkdirSync(dirname(to), { recursive: true });
    if (!(await copyKnownDir(from, to, what, log)) && !copyKnownFile(source, dest, inFolder)) return staysOut("it could not be copied");
  }
  return `./${inFolder}`;
}

/** Remove old copies from the private settings folder when the person's folder also has that name */
function removeStaleCopies(dest: string, source: string, keep: ReadonlySet<string>): void {
  for (const name of readdirSync(source)) {
    if (!keep.has(name)) removeNoFollow(join(dest, name));
  }
}

function writeCopyText(path: string, data: string | Uint8Array): void {
  removeNoFollow(path);
  writeFileSync(path, data, { flag: "wx", mode: 0o644 });
}

/**
 * Copy a JSON settings file, dropping its comments, with what `change` makes of its settings. One that
 * cannot be parsed is copied as it is: whoever puts the copy into a sandbox leaves it out.
 */
async function copySettingsFile(source: string, dest: string, name: string, change: (root: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<void> {
  if (!copyKnownFile(source, dest, name)) return;
  const copy = join(dest, name);
  let root: Record<string, unknown>;
  try {
    root = asRecord(JSON.parse(jsoncToJson(readFileSync(copy, "utf8")))) ?? {};
  } catch {
    return;
  }
  writeCopyText(copy, `${JSON.stringify(await change(root), null, 2)}\n`);
}

/** Resolve opencode's {file:...} references relative to the person's settings folder, ~ as their home */
export function opencodeFileResolver(ctx: AgentSandboxContext): (spec: string) => string | undefined {
  return (spec: string) => {
    if (!spec.trim()) return undefined;
    try {
      return readFileSync(resolve(opencodeConfigSource(ctx), expandHome(spec.trim(), hostHomeOf(ctx))), "utf8");
    } catch {
      return undefined;
    }
  };
}

/** Replace opencode's {file:...} references in one string by the trimmed host file content */
export function resolveOpencodeFileRefs(value: string, resolveFile: (spec: string) => string | undefined): string {
  if (!/\{file:[^}]*\}/.test(value)) return value;
  return value.replace(/\{file:([^}]*)\}/g, (all, spec: string) => {
    const content = resolveFile(spec.trim());
    return content === undefined ? all : content.trim();
  });
}

/** Replace {file:...} references in every string of a parsed settings value */
export function resolveOpencodeFileRefsDeep(value: unknown, resolveFile: (spec: string) => string | undefined): unknown {
  if (typeof value === "string") return resolveOpencodeFileRefs(value, resolveFile);
  if (Array.isArray(value)) return value.map((entry) => resolveOpencodeFileRefsDeep(entry, resolveFile));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      out[key] = lower === "permission" || lower === "permissions" || lower === "keybinds" ? entry : resolveOpencodeFileRefsDeep(entry, resolveFile);
    }
    return out;
  }
  return value;
}

/** Does an entry in the settings name a path, not a package? */
const isPath = (name: string): boolean => /^(\.{1,2}(\/|$)|\/|~|file:\/\/)/.test(name);

/**
 * The plugins the copied opencode settings name: a file of the settings folder is copied, a package
 * comes from opencode's cache, where the host has it installed, and a path elsewhere is left out.
 */
async function bringOpencodePlugins(ctx: AgentSandboxContext, root: Record<string, unknown>, dest: string, log?: Log): Promise<void> {
  const packages = opencodePackagesSource(ctx);
  for (const field of ["plugin", "plugins"]) {
    const plugins = root[field];
    if (!Array.isArray(plugins)) continue;
    const brought: unknown[] = [];
    for (const plugin of plugins as unknown[]) {
      const named = asRecord(plugin);
      const nameField = named && ["package", "source", "path", "name"].find((key) => typeof named[key] === "string");
      const name = Array.isArray(plugin) ? plugin[0] : named ? named[nameField ?? ""] : plugin;
      const what = `opencode's plugin ${name}`;
      if (typeof name === "string" && isPath(name)) {
        const path = await bringPath(ctx, name, opencodeConfigSource(ctx), dest, what, log);
        if (path) brought.push(Array.isArray(plugin) ? [path, ...plugin.slice(1)] : named ? { ...named, [nameField!]: path } : path);
        continue;
      }
      brought.push(plugin);
      if (typeof name !== "string") continue;
      const folder = [name, `${name}@latest`].find((each) => existsSync(join(packages, each)));
      // each update has a folder of its own, named after the time; opencode takes the last
      const last = folder && readdirSync(join(packages, folder)).filter((each) => /^\d+$/.test(each)).sort((a, b) => Number(a) - Number(b)).at(-1);
      if (!last) log?.(`Sandbox: ${what} is not installed on the host; to install it in the sandbox, opencode needs registry.npmjs.org in sandboxHosts`);
      else {
        const to = ensureRealDir(ctx.home, ".cache", "opencode", "npm", ...folder.split("/"));
        await copyKnownDir(join(packages, folder, last), join(to, last), what, log);
      }
    }
    root[field] = brought;
  }
}

/** Everything the preparations write, by its path in the private home; the rest there is the agents' own */
const PREPARED_PATHS: readonly string[] = [
  ...[...OPENCODE_SETTINGS_NAMES, ...OPENCODE_CONFIG_DIRS].map((name) => join(".config", "opencode", name)),
  join(".cache", "opencode", "npm"),
  ...[...PI_AGENT_SETTINGS_NAMES, ...PI_AGENT_DIRS].map((name) => join("pi-agent", name)),
  join(".claude", "settings.json"),
  join(".claude", "CLAUDE.md"),
];

/** What has to go before this prepared home is written over an older one: also the folders the settings name */
export function preparedPaths(home: string): string[] {
  const own = [relative(home, opencodeConfigDirForHome(home)), relative(home, piAgentDir(home))]
    .filter((dir) => existsSync(join(home, dir)))
    .flatMap((dir) => readdirSync(join(home, dir)).map((name) => join(dir, name)));
  return [...new Set([...PREPARED_PATHS, ...own])];
}

/**
 * Prepare the run's private home for opencode: only the settings files and subfolders opencode itself
 * knows are copied, and its plugins. Everything else in the person's settings folder stays on the
 * host, and so does the login, whose keys go another way (box-settings.ts).
 */
export async function prepareOpencodeHome(ctx: AgentSandboxContext, log?: Log): Promise<void> {
  const dest = ensureRealDir(ctx.home, ".config", "opencode");
  const source = opencodeConfigSource(ctx);
  if (!existsSync(source)) return;
  removeStaleCopies(dest, source, new Set([...OPENCODE_SETTINGS_NAMES, ...OPENCODE_CONFIG_DIRS]));
  for (const name of OPENCODE_CONFIG_DIRS) await copyKnownDir(join(source, name), join(dest, name), `opencode's ${name}`, log);
  copyKnownFile(source, dest, "AGENTS.md");
  for (const name of OPENCODE_SETTINGS_NAMES.filter((each) => each !== "AGENTS.md")) {
    await copySettingsFile(source, dest, name, async ({ mcp, ...root }) => {
      // the files they refer to need not be copied then; of an MCP server the reference stays, since
      // it says that the value may be a key (settings-secrets.ts)
      const resolved = resolveOpencodeFileRefsDeep(root, opencodeFileResolver(ctx)) as Record<string, unknown>;
      await bringOpencodePlugins(ctx, resolved, dest, log);
      return { ...resolved, ...(mcp === undefined ? {} : { mcp }) };
    });
  }
}

/** Resource lists in pi's settings, whose entries may be paths; a pattern may begin with !, + or - */
const PI_RESOURCE_LISTS = ["packages", "extensions", "skills", "prompts", "themes"];

/** Whether a pi settings entry names a path in the agent's folder to copy, not a package source, builtin or pattern */
function isPiPath(name: string, source: string): boolean {
  if (name.trim() !== name || name === "" || /^(npm:|git:|github:|https?:|ssh:|builtin:|[!+-])/.test(name)) return false;
  // pi also takes bare relative paths; only one that is there is a local path, not a git source
  return isPath(name) || existsSync(resolve(source, name));
}

async function bringPiResources(ctx: AgentSandboxContext, root: Record<string, unknown>, dest: string, log?: Log): Promise<void> {
  const source = piAgentSource(ctx);
  const bring = async (field: string, entries: unknown[]): Promise<unknown[]> => {
    const brought: unknown[] = [];
    for (const entry of entries) {
      const name = asRecord(entry)?.source ?? entry;
      const local = typeof name === "string" && isPiPath(name, source);
      const path = local ? await bringPath(ctx, name, source, dest, `pi's ${field} entry ${name}`, log) : undefined;
      if (!local) brought.push(entry);
      else if (path) brought.push(typeof entry === "string" ? path : { ...asRecord(entry), source: path });
    }
    return brought;
  };
  for (const field of PI_RESOURCE_LISTS) {
    if (Array.isArray(root[field])) root[field] = await bring(field, root[field]);
  }
  // before version 2 pi took skills as skills.customDirectories
  const skills = asRecord(root.skills);
  if (Array.isArray(skills?.customDirectories)) skills.customDirectories = await bring("skills", skills.customDirectories);
  // programs of the host
  for (const field of ["shellPath", "npmCommand"]) {
    if (root[field] !== undefined) log?.(`Sandbox: pi's setting ${field} stays out of the sandbox: it names a program of the host`);
    delete root[field];
  }
}

/**
 * Prepare the run's private home for pi. Only the files and subfolders pi itself knows are copied, and
 * old copies that are not on the lists are removed.
 */
export async function preparePiHome(ctx: AgentSandboxContext, log?: Log): Promise<void> {
  const dest = ensureRealDir(ctx.home, "pi-agent");
  ensureRealDir(ctx.home, "sessions");
  const source = piAgentSource(ctx);
  if (!existsSync(source)) return;
  removeStaleCopies(dest, source, new Set([...PI_AGENT_SETTINGS_NAMES, ...PI_AGENT_DIRS, "sessions"]));
  for (const name of PI_AGENT_DIRS) await copyKnownDir(join(source, name), join(dest, name), `pi's ${name}`, log);
  for (const name of PI_AGENT_SETTINGS_NAMES) {
    if (!["models.json", "settings.json", "mcp.json"].includes(name)) copyKnownFile(source, dest, name);
    else {
      await copySettingsFile(source, dest, name, async (root) => {
        if (name === "settings.json") await bringPiResources(ctx, root, dest, log);
        return root;
      });
    }
  }
  if (existsSync(join(source, "mcp-auth.json"))) log?.("Sandbox: pi's sign-ins to MCP servers (mcp-auth.json) stay out of the sandbox: their tokens have to be renewed");
}

/** The @path files a CLAUDE.md imports: like Claude Code, only in Markdown text and after whitespace */
function claudeMdImports(text: string): string[] {
  const found = new Set<string>();
  void walkTokens(lexer(text), (token) => {
    if (token.type !== "text" || token.tokens) return;
    for (const [, raw] of (token.text as string).matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)) {
      const path = raw!.replace(/\\ /g, " ").replace(/#.*$/, "").replace(/[.,;:!?]+$/, "");
      if (path) found.add(`@${path}`);
    }
  });
  return [...found];
}

/** The content of a file, following links; undefined when it is missing, unreadable or not a file */
function readIfFile(path: string): Buffer | undefined {
  try {
    return statSync(path).isFile() ? readFileSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/** The person's Claude settings; undefined when the file is missing or broken */
function readClaudeSettings(path: string): Record<string, unknown> | undefined {
  const text = readIfFile(path)?.toString("utf8");
  if (text === undefined) return undefined;
  try {
    return asRecord(JSON.parse(jsoncToJson(text)));
  } catch {
    return undefined;
  }
}

/**
 * Prepare the run's private home for Claude Code in a sandbox: copy CLAUDE.md as it is and a
 * copy of settings.json with only the allowlisted settings into .claude/, replacing just these two
 * files and leaving Claude's own sessions and state alone. Nothing else of the person's folder gets
 * in, and the person's files are only read. The log names each omitted setting and @path import,
 * without its value.
 */
export function prepareClaudeHome(ctx: AgentSandboxContext, log?: (message: string) => void): void {
  const dest = ensureRealDir(ctx.home, ".claude");
  const source = claudeConfigSource(ctx);

  const settingsCopy = join(dest, "settings.json");
  const settings = readClaudeSettings(join(source, "settings.json"));
  if (settings) {
    const allowed: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(settings)) {
      if (CLAUDE_SETTINGS_ALLOWLIST.has(name)) allowed[name] = value;
      else log?.(`Sandbox: Claude setting left out of the sandbox: ${name}`);
    }
    writeCopyText(settingsCopy, `${JSON.stringify(allowed, null, 2)}\n`);
  } else {
    removeNoFollow(settingsCopy);
  }

  const claudeMdCopy = join(dest, "CLAUDE.md");
  const claudeMd = readIfFile(join(source, "CLAUDE.md"));
  if (claudeMd) {
    writeCopyText(claudeMdCopy, claudeMd);
    if (log) for (const file of claudeMdImports(claudeMd.toString("utf8"))) log(`Sandbox: CLAUDE.md @path file left out of the sandbox: ${file}`);
  } else {
    removeNoFollow(claudeMdCopy);
  }
}

/** Hosts opencode needs for its own models and for the GitHub Copilot login (fixed, not from a worktree) */
export const OPENCODE_OWN_HOSTS = ["models.opencode.ai", "opencode.ai", "api.github.com", "api.githubcopilot.com"] as const;

/** Strip line and block comments and trailing commas outside strings, so JSONC settings can be parsed */
export function jsoncToJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < n && text[i] !== "\n") i++;
      if (i < n) out += "\n";
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  // Trailing commas before a closing brace or bracket, outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!;
    if (inString) {
      cleaned += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += c;
  }
  return cleaned;
}

function portOfUrl(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

function addBaseUrl(value: string, hosts: Set<string>, localPorts: Set<number>): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  const port = portOfUrl(url);
  if (!Number.isInteger(port) || port <= 0 || url.hostname === "") return;
  if (isLoopbackHost(url.hostname)) localPorts.add(port);
  else hosts.add(`${url.hostname}:${port}`);
}

/** The setting with the address of a model server; opencode also takes `api`, which is no address in pi's settings */
export const isAddressField = (key: string): boolean => /^(base[-_]?url|api)$/i.test(key);

function addBaseUrls(value: unknown, hosts: Set<string>, localPorts: Set<number>): void {
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    for (const entry of value) addBaseUrls(entry, hosts, localPorts);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isAddressField(key) && typeof entry === "string") {
      addBaseUrl(entry, hosts, localPorts);
    } else {
      addBaseUrls(entry, hosts, localPorts);
    }
  }
}

/**
 * Add the base URLs in one settings file: parsed as JSONC, with a regex fallback for unusual files.
 * Returns the parsed settings, or undefined for a file that cannot be read or parsed.
 */
function collectBaseUrlsFromFile(path: string, hosts: Set<string>, localPorts: Set<number>): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const settings: unknown = JSON.parse(jsoncToJson(text));
    addBaseUrls(settings, hosts, localPorts);
    return settings;
  } catch {
    for (const match of text.matchAll(/"(?:baseURL|baseUrl)"\s*:\s*"([^"]+)"/gi)) addBaseUrl(match[1]!, hosts, localPorts);
    return undefined;
  }
}

/** The person's opencode settings files that may name model providers */
export function opencodeSettingsFiles(ctx: AgentSandboxContext): string[] {
  const dir = opencodeConfigSource(ctx);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => /^(opencode|config)\.jsonc?$/i.test(name))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** The person's opencode agent files (Markdown), which may name a model of their own */
function opencodeAgentFiles(ctx: AgentSandboxContext): string[] {
  return ["agent", "agents", "mode", "modes"].flatMap((name) => {
    const dir = join(opencodeConfigSource(ctx), name);
    try {
      return readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".md"))
        .map((file) => join(dir, file));
    } catch {
      return [];
    }
  });
}

/** The person's pi settings files that may name model providers or MCP servers */
export function piSettingsFiles(ctx: AgentSandboxContext): string[] {
  const dir = piAgentSource(ctx);
  return ["models.json", "settings.json", "mcp.json", "auth.json"].map((name) => join(dir, name));
}

function networkRules(hosts: ReadonlySet<string>, localPorts: ReadonlySet<number>): SandboxNetworkRules {
  return { hosts: [...hosts].sort(), localPorts: [...localPorts].sort((a, b) => a - b) };
}

interface OpencodeSettingsInfo {
  hosts: Set<string>;
  localPorts: Set<number>;
  /** Ids of the providers with a base URL of their own */
  baseUrlProviders: Set<string>;
  /** Model ids each provider defines, to resolve a model named without a provider */
  providerModels: Map<string, Set<string>>;
  /** Top-level default models; a ref without a model is an unclear one */
  defaultModels: ModelRef[];
  /** Models of the settings' agents and for side work such as titles; a ref without a model is an unclear one */
  sideModels: ModelRef[];
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The providers a settings file names, by id: opencode 1 has them under `provider` */
export const providerEntries = (root: Record<string, unknown> | undefined): [string, unknown][] =>
  [root?.provider, root?.providers].flatMap((all) => Object.entries(asRecord(all) ?? {}));

function hasBaseUrl(value: unknown): boolean {
  const hosts = new Set<string>();
  const localPorts = new Set<number>();
  addBaseUrls(value, hosts, localPorts);
  return hosts.size + localPorts.size > 0;
}

/** Split "provider/model" at the first slash, unless the provider is named on its own */
function parseModelRef(ref: ModelRef): ModelRef {
  let provider = ref.provider?.trim();
  let model = ref.model?.trim();
  const slash = model?.indexOf("/") ?? -1;
  if (!provider && model && slash > 0) {
    provider = model.slice(0, slash).trim();
    model = model.slice(slash + 1).trim();
  }
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

/** A model in the settings: "provider/model" or { providerID, model }; anything else is unclear ({}) */
function settingsModelRef(value: unknown): ModelRef {
  if (typeof value === "string") return parseModelRef({ model: value });
  const { providerID, model } = asRecord(value) ?? {};
  return typeof providerID === "string" && typeof model === "string" ? parseModelRef({ provider: providerID, model }) : {};
}

function collectOpencodeModels(root: Record<string, unknown>, info: OpencodeSettingsInfo): void {
  for (const [id, def] of providerEntries(root)) {
    // a base URL of a single model says nothing about the provider's other models
    const { models, ...provider } = asRecord(def) ?? {};
    if (hasBaseUrl(provider)) info.baseUrlProviders.add(id);
    const names = info.providerModels.get(id) ?? new Set<string>();
    for (const name of Object.keys(asRecord(models) ?? {})) names.add(name);
    info.providerModels.set(id, names);
  }
  if (root.model !== undefined) info.defaultModels.push(settingsModelRef(root.model));
  if (root.small_model !== undefined) info.sideModels.push(settingsModelRef(root.small_model));
  for (const agents of [root.agent, root.agents, root.mode]) {
    for (const def of Object.values(asRecord(agents) ?? {})) {
      const model = asRecord(def)?.model;
      if (model !== undefined) info.sideModels.push(settingsModelRef(model));
    }
  }
}

/** The model an agent file names in its front matter; undefined when it names none */
function agentFileModel(path: string): ModelRef | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const model = /^["']?model["']?[ \t]*:(.*)$/m.exec(frontMatter ?? "")?.[1];
  return model === undefined ? undefined : settingsModelRef(model.replace(/["']/g, ""));
}

function collectOpencodeSettings(ctx: AgentSandboxContext): OpencodeSettingsInfo {
  const info: OpencodeSettingsInfo = {
    hosts: new Set(),
    localPorts: new Set(),
    baseUrlProviders: new Set(),
    providerModels: new Map(),
    defaultModels: [],
    sideModels: [],
  };
  for (const file of opencodeSettingsFiles(ctx)) {
    const root = asRecord(collectBaseUrlsFromFile(file, info.hosts, info.localPorts));
    if (root) collectOpencodeModels(root, info);
    else info.sideModels.push({}); // it may name any model
  }
  for (const file of opencodeAgentFiles(ctx)) {
    const model = agentFileModel(file);
    if (model) info.sideModels.push(model);
  }
  return info;
}

/** Whether opencode would use a provider with a base URL from the person's settings for this model */
function modelUsesBaseUrl({ provider, model }: ModelRef, info: OpencodeSettingsInfo): boolean {
  if (!model) return false;
  if (provider) return info.baseUrlProviders.has(provider);
  const offering = [...info.providerModels].filter(([, models]) => models.has(model)).map(([id]) => id);
  return offering.length === 1 && info.baseUrlProviders.has(offering[0]!);
}

/**
 * The models the stages name, and whether one uses the default of the settings: a stage without a
 * model does (a provider alone chooses none). Without a default opencode takes a model of its own
 * from the internet.
 */
function stageModels(models: readonly ModelRef[]): { stages: ModelRef[]; usesDefault: boolean } {
  const refs = models.map(parseModelRef);
  return { stages: refs.filter((ref) => ref.model), usesDefault: refs.length === 0 || refs.some((ref) => !ref.model) };
}

/**
 * What opencode needs in the network: base URLs of the providers in the person's opencode settings
 * (with their ports), the fixed hosts of opencode's own models and the GitHub Copilot login only
 * when a model of the run may come from there. Never a file in the worktree.
 */
export function opencodeSandboxNetwork(ctx: AgentSandboxContext, models: readonly ModelRef[] = []): SandboxNetworkRules {
  const info = collectOpencodeSettings(ctx);
  const { stages, usesDefault } = stageModels(models);
  const candidates = [...info.defaultModels, ...info.sideModels, ...stages];
  if (usesDefault && info.defaultModels.length === 0) candidates.push({});
  const ownHosts = candidates.every((ref) => modelUsesBaseUrl(ref, info)) ? [] : OPENCODE_OWN_HOSTS;
  return networkRules(new Set([...ownHosts, ...info.hosts]), info.localPorts);
}

/**
 * What pi needs in the network: base URLs of the providers in the person's pi settings, with their
 * ports. Never a file in the worktree.
 */
export function piSandboxNetwork(ctx: AgentSandboxContext): SandboxNetworkRules {
  const hosts = new Set<string>();
  const localPorts = new Set<number>();
  for (const file of piSettingsFiles(ctx)) {
    // mcp.json names MCP servers, not model providers: its hosts are not opened for the run
    if (basename(file) === "mcp.json") continue;
    collectBaseUrlsFromFile(file, hosts, localPorts);
  }
  return networkRules(hosts, localPorts);
}

export const CLAUDE_HOST = "api.anthropic.com";

/**
 * What Claude Code needs in the network: only `api.anthropic.com`, which is the host its login or
 * API key belongs to.
 */
export function claudeSandboxNetwork(): SandboxNetworkRules {
  return networkRules(new Set([CLAUDE_HOST]), new Set());
}
