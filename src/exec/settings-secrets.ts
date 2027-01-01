// API keys in the person's opencode and pi settings: which provider they belong to, which hosts
// they may be sent to, and the copies in the run's private home with placeholders instead of keys.
// The keys stay on the host; a provider without a base URL next to its key uses its known host.
//
// A key is known by the name of its setting, by its place (a header, a variable of an MCP server, an
// option in a command, the address), or by its look. Of an MCP server rather too much is taken for a
// key than too little: its settings are free text, and nobody else looks at them.

import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type AgentSandboxContext,
  asRecord,
  hostEnvOf,
  jsoncToJson,
  opencodeAuthSource,
  opencodeFileResolver,
  opencodeSettingsFiles,
  piSettingsFiles,
  providerEntries,
  resolveOpencodeFileRefsDeep,
} from "./agent-sandbox.ts";
import { removeNoFollow } from "./private-fs.ts";

export type SettingsSource = "opencode" | "pi";

export interface SettingsHost {
  host: string;
  /** From the URL, or 80 for http without one; missing: https without one */
  port?: number;
  /** The address begins with http: what is sent there is not encrypted */
  plain?: true;
}

export interface SettingsSecretOccurrence {
  source: SettingsSource;
  /** Provider id, "mcp.<name>", or "unknown" outside provider and MCP entries */
  provider: string;
  /** Provider base URLs plus its models' base URLs, or an MCP url */
  hosts: SettingsHost[];
  /** The value the agent sends, with what it refers to: pi's $VARIABLE, opencode's {file:...} and {env:...}; empty for a `command` */
  value: string;
  /** The literal text in the settings file */
  rawValue: string;
  /** pi runs this and takes what it prints as the value */
  command?: string;
  /** `rawValue` is only a part of the text at `path`, such as one option of a command */
  part?: true;
  /** It only stands where a key may stand, such as among the variables of an MCP server, and does not look like one */
  unlikely?: true;
  /** The person's settings file, its copy in the private home, and the place in both */
  file: string;
  copy: string;
  path: Array<string | number>;
}

export interface SettingsSecretsPlan {
  occurrences: SettingsSecretOccurrence[];
}

// Hosts of the providers pi and opencode know by id. A provider with a base URL in the settings
// never uses this table: its key belongs to the host of that base URL.
const KNOWN_HOSTS: Record<string, string> = Object.fromEntries(
  `anthropic=api.anthropic.com ant-ling=api.ant-ling.com baseten=inference.baseten.co cerebras=api.cerebras.ai
cohere=api.cohere.com deepinfra=api.deepinfra.com deepseek=api.deepseek.com fireworks=api.fireworks.ai
google-ai-ultra=generativelanguage.googleapis.com google=generativelanguage.googleapis.com groq=api.groq.com
huggingface=router.huggingface.co kimi-coding=api.kimi.com meta=api.meta.ai minimax=api.minimax.io
minimax-cn=api.minimaxi.com mistral=api.mistral.ai moonshot=api.moonshot.ai moonshotai=api.moonshot.ai
moonshotai-cn=api.moonshot.cn nvidia=integrate.api.nvidia.com openai=api.openai.com openai-codex=chatgpt.com
opencode=opencode.ai opencode-go=opencode.ai openrouter=openrouter.ai perplexity=api.perplexity.ai
qwen-token-plan=token-plan.maas.qwencloudapi.com qwen-token-plan-cn=token-plan.maas.qianwenaiapi.com
qwen-token-plan-individual=token-plan.maas.qwencloudapi.com qwen-token-plan-individual-cn=token-plan.maas.qianwenaiapi.com
together=api.together.ai typesafe=api.typesafe.ai venice=api.venice.ai vercel-ai-gateway=ai-gateway.vercel.sh
xai=api.x.ai xiaomi=api.xiaomimimo.com xiaomi-token-plan-ams=token-plan-ams.xiaomimimo.com
xiaomi-token-plan-cn=token-plan-cn.xiaomimimo.com xiaomi-token-plan-sgp=token-plan-sgp.xiaomimimo.com
zai=api.z.ai zai-coding-cn=open.bigmodel.cn zai-coding-plan=api.z.ai`
    .split(/\s+/)
    .map((entry) => entry.split("=") as [string, string]),
);
const OPENCODE_KNOWN_HOSTS: Record<string, string> = { ...KNOWN_HOSTS, "github-copilot": "api.githubcopilot.com", "google-vertex": "*.aiplatform.googleapis.com" };
const PI_KNOWN_HOSTS: Record<string, string> = { ...KNOWN_HOSTS, "github-copilot": "api.individual.githubcopilot.com" };

export function knownProviderHost(source: SettingsSource, provider: string): string | undefined {
  return (source === "opencode" ? OPENCODE_KNOWN_HOSTS : PI_KNOWN_HOSTS)[provider.toLowerCase()];
}

const COMMON_SECRET_VALUES = new Set(
  `node npm npx opencode opencode.ai lmstudio lm-studio ollama llama llama.cpp vllm sglang local-model agent agent-fab
openai anthropic claude gemini deepseek openrouter mistral localhost 127.0.0.1 secret password token apikey api-key
authorization bearer dummy test http https curl wget undefined null user-agent application text/plain`.split(/\s+/),
);

const MIN_PASS_ON_LENGTH = 8;

/** Whether a literal key is a real secret: long enough and no common word; others stay in the copy */
function isPassedOnValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= MIN_PASS_ON_LENGTH && !COMMON_SECRET_VALUES.has(trimmed.toLowerCase());
}

/** Too short or too common to be a key */
export const isDummyValue = (value: string): boolean => !isPassedOnValue(value);

/** A common word (or the provider/server id) is a dummy and no secret; other keys stay hidden. */
export function isDummyOccurrence(occurrence: SettingsSecretOccurrence): boolean {
  if (occurrence.command) return false;
  const value = occurrence.value.trim().toLowerCase();
  if (!isPassedOnValue(occurrence.value)) return true;
  if (value === occurrence.provider.toLowerCase()) return true;
  return occurrence.provider.startsWith("mcp.") && value === occurrence.provider.slice(4).toLowerCase();
}

function parseBaseUrl(value: string): SettingsHost | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    if (!host) return undefined;
    if (url.protocol === "http:") return { host, port: Number(url.port || 80), plain: true };
    return { host, ...(url.port ? { port: Number(url.port) } : {}) };
  } catch {
    return undefined;
  }
}

function addHost(out: SettingsHost[], target: SettingsHost): void {
  if (!out.some((entry) => entry.host === target.host && entry.port === target.port)) out.push(target);
}

/** Find every base URL in a provider's settings (provider options/settings and its models) */
function collectBaseUrls(source: SettingsSource, node: unknown, out: SettingsHost[]): boolean {
  let found = false;
  if (Array.isArray(node)) {
    for (const entry of node) if (collectBaseUrls(source, entry, out)) found = true;
    return found;
  }
  for (const [key, value] of Object.entries(asRecord(node) ?? {})) {
    if (typeof value === "string") {
      const name = key.toLowerCase().replace(/[_-]/g, "");
      if (name === "baseurl") {
        found = true;
        const target = parseBaseUrl(value);
        if (target) addHost(out, target);
      } else if (source === "opencode" && name === "api") {
        const target = parseBaseUrl(value);
        if (target) {
          found = true;
          addHost(out, target);
        }
      }
    } else if (value && typeof value === "object" && collectBaseUrls(source, value, out)) {
      found = true;
    }
  }
  return found;
}

interface ProviderTargets {
  basePresent: boolean;
  hosts: SettingsHost[];
}

function collectProviderTargets(source: SettingsSource, files: readonly ParsedSettingsFile[]): Map<string, ProviderTargets> {
  const targets = new Map<string, ProviderTargets>();
  for (const file of files) {
    for (const [provider, def] of providerEntries(file.root)) {
      const entry = targets.get(provider) ?? { basePresent: false, hosts: [] };
      if (collectBaseUrls(source, def, entry.hosts)) entry.basePresent = true;
      targets.set(provider, entry);
    }
  }
  return targets;
}

function resolvedTargets(source: SettingsSource, provider: string, entry: ProviderTargets | undefined): SettingsHost[] {
  if (entry?.basePresent) return entry.hosts;
  const known = knownProviderHost(source, provider);
  return known ? [{ host: known }] : [];
}

// Names of settings, headers, options and variables that hold a key: letters, digits, _ and - ending
// in such a word (with an optional plural and id suffix for names such as accessKeyId), never a mere
// substring match. The short words count only on their own or after a separator (DB_PASS, not compat).
const CREDENTIAL_NAME_RE =
  /^(?:[a-z0-9_-]*(?:authorization|credential|cookie|password|passwd|passphrase|secret|token|key|auth)s?(?:[-_]?ids?)?|(?:[a-z0-9_-]*[_-])?pass|[a-z0-9_-]*[_-](?:pwd|pat))$/i;
const UNTOUCHED_SETTINGS = new Set(["permission", "permissions", "keybinds"]);

/** Resolve a pi settings value the way pi does; undefined when it names a variable the host does not have */
function resolvePiValue(value: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const resolved = value.replace(/\$(?:([$!])|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (_all, escaped?: string, braced?: string, plain?: string) => {
    if (escaped) return escaped;
    const content = env[(braced ?? plain)!];
    if (!content) missing = true;
    return content ?? "";
  });
  return missing || resolved === "" ? undefined : resolved;
}

/** A text as pi's settings have to give it, so that pi takes it as it stands */
export const piLiteral = (text: string): string => text.replace(/\$/g, "$$$$").replace(/^!/, "$!");

/** Opencode resolves {file:...} and {env:...} in settings; undefined when the host does not have one of them */
function opencodeLiteral(value: string, resolveFile: (spec: string) => string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const resolved = value.replace(/\{(file|env):([^}]*)\}/g, (_all, kind: string, spec: string) => {
    const content = kind === "env" ? env[spec.trim()] : resolveFile(spec.trim());
    if (content === undefined) {
      missing = true;
      return "";
    }
    return content.trim();
  });
  return missing || resolved === "" ? undefined : resolved;
}

function literalValue(
  source: SettingsSource,
  value: string,
  resolveFile: ((spec: string) => string | undefined) | undefined,
  env: NodeJS.ProcessEnv,
): { rawValue: string; value: string; command?: string } | undefined {
  if (!value.trim()) return undefined;
  if (source === "pi") {
    if (value.startsWith("!")) return { rawValue: value, value: "", command: value.slice(1) };
    const resolved = resolvePiValue(value, env);
    return resolved ? { rawValue: value, value: resolved } : undefined;
  }
  const resolved = resolveFile ? opencodeLiteral(value, resolveFile, env) : value;
  return resolved ? { rawValue: value, value: resolved } : undefined;
}

interface McpEntry {
  name: string;
  path: Array<string | number>;
  hosts: SettingsHost[];
}

interface McpServerDef {
  name: string;
  def: unknown;
  path: Array<string | number>;
}

/** Opencode 1 names servers under mcp.<name>; opencode 2 under mcp.servers.<name> */
function opencodeMcpEntries(root: Record<string, unknown>): McpServerDef[] {
  const mcp = asRecord(root.mcp);
  if (!mcp) return [];
  const out: McpServerDef[] = [];
  const servers = asRecord(mcp.servers);
  const serversIsMap =
    servers !== undefined && !(typeof servers.url === "string" || typeof servers.type === "string" || typeof servers.command === "string");
  if (serversIsMap && servers) {
    for (const [name, def] of Object.entries(servers)) out.push({ name, def, path: ["mcp", "servers", name] });
  }
  for (const [name, def] of Object.entries(mcp)) {
    if ((name !== "servers" || !serversIsMap) && asRecord(def)) out.push({ name, def, path: ["mcp", name] });
  }
  return out;
}

function piMcpEntries(root: Record<string, unknown>): McpServerDef[] {
  return Object.entries(asRecord(root.mcpServers) ?? {}).map(([name, def]) => ({ name, def, path: ["mcpServers", name] }));
}

function mcpEntriesForFile(source: SettingsSource, root: Record<string, unknown>): McpEntry[] {
  return (source === "opencode" ? opencodeMcpEntries(root) : piMcpEntries(root)).map((server) => {
    const def = asRecord(server.def);
    const target = typeof def?.url === "string" ? parseBaseUrl(def.url) : undefined;
    return { name: server.name, path: server.path, hosts: target ? [target] : [] };
  });
}

function pathStartsWith(path: ReadonlyArray<string | number>, prefix: ReadonlyArray<string | number>): boolean {
  return path.length >= prefix.length && prefix.every((part, index) => path[index] === part);
}

/** Settings that map names the person chose to entries */
const NAMED_ENTRIES = /^(providers?|models|agents?|modes?|commands?|mcp|servers|mcpServers)$/;

/** Is the entry at this path called by a name the person chose? Such a name says nothing about what is in it */
const isChosenName = (path: ReadonlyArray<string | number>, file: string): boolean =>
  path.length === 1 ? basename(file) === "auth.json" : NAMED_ENTRIES.test(String(path.at(-2)));

/** The provider an entry of the settings belongs to; pi's logins have them at the top */
function providerIdAt(path: ReadonlyArray<string | number>, file: string): string | undefined {
  const id = basename(file) === "auth.json" ? path[0] : path[0] === "provider" || path[0] === "providers" ? path[1] : undefined;
  return typeof id === "string" ? id : undefined;
}

/** The field with the variables of an MCP server or a login */
export const isEnvName = (key: unknown): boolean => /^env(ironment)?$/i.test(String(key));

/** Headers that say something about the request and hold no key */
const PLAIN_HEADER = /^(accept(-.*)?|content-.*|user-agent|referer|http-referer|origin|cache-control|x-title|anthropic-(beta|version)|openai-(beta|organization|project))$/i;

/** Keys that are known by how they begin */
const KNOWN_KEY =
  /\b(?:sk|pk|rk)[-_](?=[\w-]*\d)[\w-]{16,}|\b(?:gh[oprsu]_|github_pat_|glpat-|xox[abeoprs]-|hf_|npm_|pypi-|ya29\.|AIza|dop_v1_)(?=[\w.-]*\d)[\w.-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g;

/** What in a text begins like a known key */
export const knownKeys = (text: string): string[] => [...text.matchAll(KNOWN_KEY)].map(([key]) => key);

/** Does the text have such a key, or a private one? */
export const hasKnownKey = (text: string): boolean => text.search(KNOWN_KEY) >= 0 || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text);

/** Letters and digits as nobody writes them by hand; a commit after an @ is no key */
function randomParts(text: string): string[] {
  return [...text.matchAll(/(?<![\w@])[\w-]{16,}(?!\w)/g)]
    .map(([part]) => part)
    .filter((part) => part.split(/[-_]/).some((word) => word.length >= 12 && /[a-z]/i.test(word) && (word.match(/\d/g) ?? []).length >= 2));
}

/** What a URL has of a login: a password or lone user before the host, and parameters named like a key */
function urlSecrets(text: string): string[] {
  const found: string[] = [];
  for (const [, user = "", password] of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/([^\s/@:]*)(?::([^\s/@]*))?@/gi)) found.push(password ?? user);
  for (const [, name, value] of text.matchAll(/[?&#]([\w.-]+)=([^\s&#"']+)/g)) {
    if (CREDENTIAL_NAME_RE.test(name!) || /^(sig|signature|code)$/i.test(name!)) found.push(value!);
  }
  return found;
}

/**
 * Keys inside a text that is no key as a whole. `before` is the entry before it in a list, which may
 * be the option it belongs to; `anything`: also what only looks like a key or refers to one.
 */
function secretsInText(text: string, before: unknown, anything: boolean): string[] {
  const found = [...urlSecrets(text), ...knownKeys(text)];
  const option = typeof before === "string" ? /^--?([\w-]+)$/.exec(before)?.[1] : undefined;
  if (option && !text.startsWith("-")) {
    if (/^(H|headers?)$/.test(option)) {
      const [, name = "", value] = /^([^:=\s]+)\s*[:=]\s*(.+)$/s.exec(text) ?? [];
      if (value && !PLAIN_HEADER.test(name)) found.push(value);
    } else if (/^(u|user)$/.test(option) && text.includes(":")) found.push(text.slice(text.indexOf(":") + 1));
    else if (CREDENTIAL_NAME_RE.test(option)) found.push(text);
  }
  // NAME=value, --name=value, --name value and Name: value, also in quotes and within a shell command
  // or JSON. Only the name is taken from the text: what follows it may be the next name
  for (const [, dashes, name, separator, , quoted, plain] of text.matchAll(/(?<![\w?&#./-])(--?)?([\w-]+)(?=(?:\\?["'])?(\s*[:=]\s*|\s+)(?:(\\?["'])(.+?)\4|(?:(?:Bearer|Basic|Token)\s+)?([^\s"',;]+)))/gis)) {
    const value = (quoted ?? plain)!;
    if (!CREDENTIAL_NAME_RE.test(name!) || (!separator!.trim() && !dashes) || value.startsWith("//")) continue;
    if (anything || randomParts(value).length > 0) found.push(value);
  }
  if (anything) found.push(...randomParts(text), ...[...text.matchAll(/\{(?:env|file):[^}]*\}/g)].map(([reference]) => reference));
  // the longest first: a part of a key that was replaced already is not there any more
  return [...new Set(found)].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** Does a value look like a key wherever it stands? */
const looksLikeKey = (value: string): boolean => secretsInText(value, undefined, true).length > 0;

/** Does it refer to a file, or to a variable that is called like a key? */
const refersToKey = (text: string): boolean =>
  [...text.matchAll(/\{(env|file):([^}]*)\}|\$\{?(\w+)/g)].some(([, kind, spec, plain]) => kind === "file" || CREDENTIAL_NAME_RE.test((spec ?? plain)!.trim()));

interface ParsedSettingsFile {
  source: SettingsSource;
  file: string;
  copy: string;
  root: Record<string, unknown>;
}

interface WalkContext extends ParsedSettingsFile {
  providerTargets: Map<string, ProviderTargets>;
  mcpEntries: McpEntry[];
  resolveFile?: (spec: string) => string | undefined;
  hostEnv: NodeJS.ProcessEnv;
}

function walkSettings(node: unknown, path: Array<string | number>, ctx: WalkContext, occurrences: SettingsSecretOccurrence[]): void {
  const entries: [string | number, unknown][] = Array.isArray(node) ? [...node.entries()] : Object.entries(asRecord(node) ?? {});
  for (const [key, value] of entries) {
    if (typeof key === "string" && UNTOUCHED_SETTINGS.has(key.toLowerCase())) continue;
    const childPath = [...path, key];
    if (value && typeof value === "object") walkSettings(value, childPath, ctx, occurrences);
    if (typeof value !== "string") continue;
    const providerId = providerIdAt(childPath, ctx.file);
    const mcp = ctx.mcpEntries.find((entry) => pathStartsWith(childPath, entry.path));
    const add = (literal: ReturnType<typeof literalValue>, { part, likely = true }: { part?: true; likely?: boolean } = {}) => {
      if (!literal) return;
      occurrences.push({
        source: ctx.source,
        provider: providerId ?? (mcp ? `mcp.${mcp.name}` : "unknown"),
        hosts: providerId !== undefined ? resolvedTargets(ctx.source, providerId, ctx.providerTargets.get(providerId)) : mcp?.hosts ?? [],
        ...literal,
        file: ctx.file,
        copy: ctx.copy,
        path: childPath,
        ...(part ? { part } : {}),
        ...(likely || looksLikeKey(literal.value) ? {} : { unlikely: true }),
      });
    };
    const whole = () => literalValue(ctx.source, value, ctx.resolveFile, ctx.hostEnv);
    const parent = path.at(-1);
    // the entries of a list or a map belong to its name: "apiKeys": [...], "secrets": {...}
    const name = String(typeof key === "number" ? parent : key);
    const parentName = String(parent ?? "");
    if (CREDENTIAL_NAME_RE.test(name) || (typeof key === "string" && CREDENTIAL_NAME_RE.test(parentName) && !isChosenName(path, ctx.file)) || (/headers$/i.test(parentName) && !PLAIN_HEADER.test(name))) {
      add(whole());
      continue;
    }
    if (isEnvName(parent)) {
      // a variable that gets its value from the host, or looks like a key
      const literal = whole();
      if (literal && (literal.command || literal.value !== value || looksLikeKey(value))) add(literal, { likely: refersToKey(value) });
      continue;
    }
    const before = typeof key === "number" ? (node as unknown[])[key - 1] : undefined;
    for (const secret of secretsInText(value, before, mcp !== undefined)) {
      // of a reference only the names around it say whether it is a key
      const likely = !secret.startsWith("{env:") || refersToKey(secret) || secretsInText(value.replaceAll(secret, "x"), before, true).includes("x");
      add(ctx.source === "pi" ? { rawValue: secret, value: secret } : literalValue(ctx.source, secret, ctx.resolveFile, ctx.hostEnv), { part: true, likely });
    }
  }
}

function copyPath(ctx: AgentSandboxContext, source: SettingsSource, name: string): string {
  return source === "opencode" ? join(ctx.home, ".config", "opencode", name.toLowerCase()) : join(ctx.home, "pi-agent", name);
}

function pathEntry(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function readSettingsFile(ctx: AgentSandboxContext, source: SettingsSource, file: string): ParsedSettingsFile | undefined {
  const copy = copyPath(ctx, source, basename(file));
  // the copy, not the host's file: the preparation may have changed lists in it. A link there is not followed
  if (!pathEntry(copy)?.isFile() || !underRealDirs(ctx.home, copy)) return undefined;
  try {
    return { source, file, copy, root: asRecord(JSON.parse(jsoncToJson(readFileSync(copy, "utf8")))) ?? {} };
  } catch {
    return undefined; // whoever puts the copy into a sandbox leaves it out
  }
}

function collectSource(
  ctx: AgentSandboxContext,
  source: SettingsSource,
  files: ParsedSettingsFile[],
  occurrences: SettingsSecretOccurrence[],
): void {
  const providerTargets = collectProviderTargets(source, files);
  const resolveFile = source === "opencode" ? opencodeFileResolver(ctx) : undefined;
  for (const parsed of files) {
    const mcpEntries = mcpEntriesForFile(source, parsed.root);
    walkSettings(parsed.root, [], { ...parsed, providerTargets, mcpEntries, hostEnv: hostEnvOf(ctx), ...(resolveFile ? { resolveFile } : {}) }, occurrences);
  }
}

/** The keys in the person's settings whose copies are in this run's private home */
export function collectSettingsSecrets(ctx: AgentSandboxContext): SettingsSecretsPlan {
  const occurrences: SettingsSecretOccurrence[] = [];
  const opencodeFiles = opencodeSettingsFiles(ctx)
    .map((file) => readSettingsFile(ctx, "opencode", file))
    .filter((file): file is ParsedSettingsFile => file !== undefined);
  collectSource(ctx, "opencode", opencodeFiles, occurrences);
  const piFiles = piSettingsFiles(ctx)
    .filter(pathEntry)
    .map((file) => readSettingsFile(ctx, "pi", file))
    .filter((file): file is ParsedSettingsFile => file !== undefined);
  collectSource(ctx, "pi", piFiles, occurrences);
  return { occurrences };
}

export interface OpencodeLogins {
  /** Set when opencode's database is there and cannot be read: these are the logins of before it */
  unreadable?: true;
  /** API keys, with the hosts they may be sent to */
  keys: { provider: string; value: string; hosts: SettingsHost[] }[];
  /** GitHub's token of the Copilot login at github.com */
  copilot?: string;
  /** Providers with another login, e.g. a subscription whose token has to be renewed */
  others: string[];
}

/** What opencode has saved, by provider: in its database, and before version 2 in auth.json, which it took over once */
function readOpencodeLogins(ctx: AgentSandboxContext): { logins: Map<string, Record<string, unknown>>; unreadable: boolean } {
  const file = opencodeAuthSource(ctx);
  const logins = new Map<string, Record<string, unknown>>();
  const database = join(dirname(file), "opencode.db");
  const unreadable = existsSync(database);
  if (unreadable) {
    try {
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        // the active one of a provider last, so that it counts
        for (const { id, value } of db.prepare("SELECT integration_id AS id, value FROM credential WHERE integration_id IS NOT NULL ORDER BY active IS TRUE, time_created").all()) {
          const login = asRecord(JSON.parse(String(value)));
          if (login) logins.set(String(id), login);
        }
        return { logins, unreadable: false };
      } finally {
        db.close();
      }
    } catch {
      // a database of another version: what auth.json has is better than nothing
      logins.clear();
    }
  }
  try {
    for (const [id, login] of Object.entries(asRecord(JSON.parse(readFileSync(file, "utf8"))) ?? {})) logins.set(id, asRecord(login) ?? {});
  } catch {
    // no login, or a file opencode cannot read either
  }
  return { logins, unreadable };
}

/** What `opencode auth login` saved. The home needs its copies of the settings: they name the hosts */
export function collectOpencodeLogins(ctx: AgentSandboxContext): OpencodeLogins {
  const { logins, unreadable } = readOpencodeLogins(ctx);
  const out: OpencodeLogins = { keys: [], others: [], ...(unreadable ? { unreadable } : {}) };
  const files = opencodeSettingsFiles(ctx).flatMap((file) => readSettingsFile(ctx, "opencode", file) ?? []);
  const targets = collectProviderTargets("opencode", files);
  for (const [provider, { type, key, refresh, enterpriseUrl, metadata }] of logins) {
    if ((type === "api" || type === "key") && typeof key === "string" && key) out.keys.push({ provider, value: key, hosts: resolvedTargets("opencode", provider, targets.get(provider)) });
    else if (provider === "github-copilot" && typeof refresh === "string" && refresh && !enterpriseUrl && !asRecord(metadata)?.enterpriseUrl) out.copilot = refresh;
    else out.others.push(provider);
  }
  return out;
}

function atPath(root: unknown, path: Array<string | number>): unknown {
  return path.reduce<unknown>((node, key) => (typeof key === "number" ? (Array.isArray(node) ? node[key] : undefined) : asRecord(node)?.[key]), root);
}

function setAtPath(root: unknown, path: Array<string | number>, value: string): void {
  if (path.length === 0) return;
  const parent = atPath(root, path.slice(0, -1));
  const last = path[path.length - 1]!;
  if (typeof last === "number") {
    if (Array.isArray(parent)) parent[last] = value;
  } else {
    const object = asRecord(parent);
    if (object) object[last] = value;
  }
}

/** Whether every directory from the trusted home to this file's parent is a real directory (no links) */
function underRealDirs(home: string, path: string): boolean {
  const rel = relative(home, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  try {
    const root = lstatSync(home);
    if (!root.isDirectory() || root.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  let current = home;
  for (const part of rel.split(sep).slice(0, -1)) {
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Replace any of `parts` in a text with `replacement`, in one pass so a replacement is never searched again */
export function replaceParts(text: string, parts: readonly string[], replacement: string): string {
  const found = [...new Set(parts)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (found.length === 0) return text;
  const pattern = new RegExp(found.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(pattern, () => replacement);
}

/** Replace a copy with a new regular file, never writing through a link and also replacing read-only copies */
function writePrivateCopy(home: string, path: string, text: string): void {
  if (!underRealDirs(home, path)) return;
  removeNoFollow(path);
  writeFileSync(path, text, { flag: "wx", mode: 0o644 });
}

/**
 * Write the placeholders into the run's copies of the settings in its private home. A link left
 * there is never followed; comments are dropped, dummy values stay as they are, and opencode's
 * {file:...} references resolve from the folder of the host's file.
 */
export function hideSettingsSecrets(
  ctx: AgentSandboxContext,
  occurrences: readonly SettingsSecretOccurrence[],
  placeholderFor: (occurrence: SettingsSecretOccurrence) => string,
): void {
  for (const [copy, list] of Map.groupBy(occurrences, (occurrence) => occurrence.copy)) {
    const { source, file } = list[0]!;
    const parsed = readSettingsFile(ctx, source, file);
    if (!parsed) continue;
    const root = source === "opencode" ? resolveOpencodeFileRefsDeep(parsed.root, opencodeFileResolver(ctx)) : parsed.root;
    for (const occurrence of list) {
      const { rawValue, value, path, part } = occurrence;
      const text = atPath(root, path);
      if (typeof text !== "string") continue;
      // {file:...} in the text is resolved by now
      if (!isDummyOccurrence(occurrence)) setAtPath(root, path, part ? replaceParts(text, [rawValue, value], placeholderFor(occurrence)) : placeholderFor(occurrence));
      // a dummy the host resolves is written out: its variable is not in the box
      else if (rawValue !== value) setAtPath(root, path, part ? text.replaceAll(rawValue, () => value) : source === "pi" ? piLiteral(value) : value);
    }
    writePrivateCopy(ctx.home, copy, `${JSON.stringify(root, null, 2)}\n`);
  }
}
