// What the built-in agents need from the person's home in a sandboxed run: their settings, providers,
// plugins and extensions apply, while the agent can write its own settings copy and its sessions
// survive a restart. Each backend names the host paths the sandbox must open for reading and prepares
// its part of the run's private home.

import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ensureRealDir, removeNoFollow } from "./private-fs.ts";
import type { SandboxNetworkRules } from "./sandbox.ts";

export interface AgentSandboxContext {
  /** The run's private home */
  home: string;
  /** Host environment (tests); default process.env */
  hostEnv?: NodeJS.ProcessEnv;
  /** The person's home (tests); default hostEnv.HOME, else homedir() */
  hostHome?: string;
}

function hostEnvOf(ctx: AgentSandboxContext): NodeJS.ProcessEnv {
  return ctx.hostEnv ?? process.env;
}

function hostHomeOf(ctx: AgentSandboxContext): string {
  const env = hostEnvOf(ctx);
  if (ctx.hostHome) return ctx.hostHome;
  if (env.HOME) return env.HOME;
  return homedir();
}

function absoluteFromHome(value: string, home: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(home, value);
}

function xdgConfigHome(ctx: AgentSandboxContext): string {
  const env = hostEnvOf(ctx);
  return env.XDG_CONFIG_HOME ? absoluteFromHome(env.XDG_CONFIG_HOME, hostHomeOf(ctx)) : join(hostHomeOf(ctx), ".config");
}

function xdgDataHome(ctx: AgentSandboxContext): string {
  const env = hostEnvOf(ctx);
  return env.XDG_DATA_HOME ? absoluteFromHome(env.XDG_DATA_HOME, hostHomeOf(ctx)) : join(hostHomeOf(ctx), ".local", "share");
}

/** The person's opencode settings folder */
export function opencodeConfigSource(ctx: AgentSandboxContext): string {
  return join(xdgConfigHome(ctx), "opencode");
}

/** The person's opencode login file */
export function opencodeAuthSource(ctx: AgentSandboxContext): string {
  return join(xdgDataHome(ctx), "opencode", "auth.json");
}

/** The private home's opencode settings folder (writable by the run) */
export function opencodeConfigDirForHome(home: string): string {
  return join(home, ".config", "opencode");
}

/** Where the private home's opencode login link goes */
export function opencodeAuthForHome(home: string): string {
  return join(home, ".local", "share", "opencode", "auth.json");
}

/** The person's pi agent folder */
export function piAgentSource(ctx: AgentSandboxContext): string {
  const env = hostEnvOf(ctx);
  return env.PI_CODING_AGENT_DIR ? absoluteFromHome(env.PI_CODING_AGENT_DIR, hostHomeOf(ctx)) : join(hostHomeOf(ctx), ".pi", "agent");
}

/** The run's pi agent folder, with copied settings files and linked subfolders */
export function piAgentDir(home: string): string {
  return join(home, "pi-agent");
}

/** The run's pi sessions folder, kept across a restart */
export function piSessionsDir(home: string): string {
  return join(home, "sessions");
}

/** Copy a file, link a folder into a real directory, replacing a link without following it */
function copyOrLink(from: string, parent: string, name: string): void {
  const real = realpathSync(from);
  const st = statSync(real);
  const to = join(parent, name);
  removeNoFollow(to);
  if (st.isDirectory()) symlinkSync(real, to, "dir");
  else if (st.isFile()) copyFileSync(real, to);
}

/** Link a file to its real path, which the sandbox must allow reading (opencode's login) */
function linkFile(from: string, parent: string, name: string): void {
  const real = realpathSync(from);
  const to = join(parent, name);
  removeNoFollow(to);
  symlinkSync(real, to);
}

/**
 * Prepare the run's private home for opencode: files of the person's settings folder are copied,
 * subfolders are links to the real ones, and the login is a link to the real file. opencode can
 * write its own folder (it writes .gitignore and package.json there) without changing the person's.
 */
export function prepareOpencodeHome(ctx: AgentSandboxContext): void {
  const dest = ensureRealDir(ctx.home, ".config", "opencode");
  const source = opencodeConfigSource(ctx);
  if (existsSync(source)) {
    for (const entry of readdirSync(source)) {
      const from = join(source, entry);
      try {
        realpathSync(from);
      } catch {
        continue; // broken link
      }
      copyOrLink(from, dest, entry);
    }
  }
  const authParent = ensureRealDir(ctx.home, ".local", "share", "opencode");
  const auth = opencodeAuthSource(ctx);
  if (existsSync(auth)) {
    linkFile(auth, authParent, "auth.json");
  }
}

/** Host paths opencode needs readable in the sandbox: its settings folder, linked subfolders and its login file */
export function opencodeSandboxRead(ctx: AgentSandboxContext): string[] {
  const out = new Set<string>();
  const config = opencodeConfigSource(ctx);
  if (existsSync(config)) {
    out.add(realpathSync(config));
    for (const entry of readdirSync(config)) {
      try {
        const real = realpathSync(join(config, entry));
        if (statSync(real).isDirectory()) out.add(real);
      } catch {
        // broken link
      }
    }
  }
  const auth = opencodeAuthSource(ctx);
  if (existsSync(auth)) out.add(realpathSync(auth));
  return [...out];
}

/** The subfolders of the person's pi agent folder (sessions left out) that the run links to */
function piLinkedDirs(ctx: AgentSandboxContext): string[] {
  const source = piAgentSource(ctx);
  if (!existsSync(source)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(source)) {
    if (entry === "sessions") continue;
    const p = join(source, entry);
    try {
      const real = realpathSync(p);
      if (statSync(real).isDirectory()) out.push(real);
    } catch {
      // broken link
    }
  }
  return out.sort();
}

/**
 * Prepare the run's private home for pi: files of the person's ~/.pi/agent are copied (settings,
 * models, login), subfolders (extensions, npm, …) are links to the real ones, sessions left out.
 */
export function preparePiHome(ctx: AgentSandboxContext): void {
  const dest = ensureRealDir(ctx.home, "pi-agent");
  ensureRealDir(ctx.home, "sessions");
  const source = piAgentSource(ctx);
  if (!existsSync(source)) return;
  for (const entry of readdirSync(source)) {
    if (entry === "sessions") continue;
    const from = join(source, entry);
    try {
      realpathSync(from);
    } catch {
      continue; // broken link
    }
    copyOrLink(from, dest, entry);
  }
}

/** Host paths pi needs readable in the sandbox: the linked subfolders (extensions, skills, …) */
export function piSandboxRead(ctx: AgentSandboxContext): string[] {
  return piLinkedDirs(ctx);
}

/** Hosts opencode needs for its own models and for the GitHub Copilot login (fixed, not from a worktree) */
export const OPENCODE_OWN_HOSTS = ["models.opencode.ai", "opencode.ai", "api.github.com", "api.githubcopilot.com"] as const;

/** Strip line and block comments and trailing commas outside strings, so JSONC settings can be parsed */
function jsoncToJson(text: string): string {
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

function isLocalHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "0.0.0.0" || h.startsWith("127.");
}

function portOfUrl(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

function addBaseUrls(value: unknown, hosts: Set<string>, localPorts: Set<number>): void {
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    for (const entry of value) addBaseUrls(entry, hosts, localPorts);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key.toLowerCase() === "baseurl" && typeof entry === "string") {
      let url: URL;
      try {
        url = new URL(entry);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const port = portOfUrl(url);
      if (!Number.isInteger(port) || port <= 0 || url.hostname === "") continue;
      if (isLocalHostname(url.hostname)) localPorts.add(port);
      else hosts.add(`${url.hostname}:${port}`);
    } else {
      addBaseUrls(entry, hosts, localPorts);
    }
  }
}

/** Base URLs in one settings file: parsed as JSONC, with a regex fallback for unusual files */
function collectBaseUrlsFromFile(path: string, hosts: Set<string>, localPorts: Set<number>): void {
  if (!existsSync(path)) return;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  try {
    addBaseUrls(JSON.parse(jsoncToJson(text)), hosts, localPorts);
  } catch {
    for (const match of text.matchAll(/"(?:baseURL|baseUrl)"\s*:\s*"([^"]+)"/gi)) {
      let url: URL;
      try {
        url = new URL(match[1]!);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const port = portOfUrl(url);
      if (!Number.isInteger(port) || port <= 0 || url.hostname === "") continue;
      if (isLocalHostname(url.hostname)) localPorts.add(port);
      else hosts.add(`${url.hostname}:${port}`);
    }
  }
}

/** The person's opencode settings files that may name model providers */
function opencodeSettingsFiles(ctx: AgentSandboxContext): string[] {
  const dir = opencodeConfigSource(ctx);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => /^(opencode|config)\.jsonc?$/.test(name))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** The person's pi settings files that may name model providers */
function piSettingsFiles(ctx: AgentSandboxContext): string[] {
  const dir = piAgentSource(ctx);
  return ["models.json", "settings.json", "auth.json"].map((name) => join(dir, name));
}

function networkFromSettings(files: readonly string[], fixedHosts: readonly string[], allowLocalBinding: boolean): SandboxNetworkRules {
  const hosts = new Set<string>(fixedHosts);
  const localPorts = new Set<number>();
  for (const file of files) collectBaseUrlsFromFile(file, hosts, localPorts);
  return {
    hosts: [...hosts].sort(),
    localPorts: [...localPorts].sort((a, b) => a - b),
    ...(allowLocalBinding ? { allowLocalBinding: true } : {}),
  };
}

/**
 * What opencode needs in the network: base URLs of the providers in the person's opencode settings
 * (with their ports), the fixed hosts of opencode's own models and the GitHub Copilot login, and
 * allowLocalBinding because opencode does not start without it. Never a file in the worktree.
 */
export function opencodeSandboxNetwork(ctx: AgentSandboxContext): SandboxNetworkRules {
  return networkFromSettings(opencodeSettingsFiles(ctx), OPENCODE_OWN_HOSTS, true);
}

/**
 * What pi needs in the network: base URLs of the providers in the person's pi settings, with their
 * ports. Never a file in the worktree, and no allowLocalBinding.
 */
export function piSandboxNetwork(ctx: AgentSandboxContext): SandboxNetworkRules {
  return networkFromSettings(piSettingsFiles(ctx), [], false);
}
