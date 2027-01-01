// The settings of a run's agents for a box. The copy is made in a temporary folder no run sees, and is
// complete before it goes in: each key is replaced by the name of a variable, whose value OpenShell
// puts into the requests to the key's own hosts (openshell-provider.ts). A key that OpenShell cannot
// pass on is left out, and the run's log says which one and why.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { CLAUDE_HOST, asRecord, hostEnvOf, isAddressField, opencodeConfigDirForHome, piAgentDir, providerEntries } from "./agent-sandbox.ts";
import { forEachOf } from "./copy-tree.ts";
import { isLoopbackHost } from "./sandbox-hosts.ts";
import type { SandboxRun } from "./sandbox.ts";
import { type SettingsHost, type SettingsSecretOccurrence, type SettingsSource, collectOpencodeLogins, collectSettingsSecrets, hasKnownKey, hideSettingsSecrets, isDummyOccurrence, isDummyValue, isEnvName, knownKeys, piLiteral, replaceParts } from "./settings-secrets.ts";

/** A key that OpenShell puts into requests, in one header and for its hosts only */
export interface BoxKey {
  /** The variable that holds its placeholder in the box */
  envName: string;
  value: string;
  header: string;
  /** Sent as `Bearer <key>`; otherwise the key is the whole value of the header */
  bearer: boolean;
  hosts: (SettingsHost & { port: number })[];
}

type Header = Pick<BoxKey, "header" | "bearer">;

export interface BoxSettings {
  /** Folder of the host with the home for the box, without any key; remove() deletes it */
  home: string;
  keys: BoxKey[];
  remove(): Promise<void>;
}

/** The name of this Mac in a box */
export const HOST_IN_BOX = "host.docker.internal";

/** Claude Code's login and API key, taken from the daemon's environment, and the header of each */
const CLAUDE_KEYS: Readonly<Record<string, Header>> = {
  CLAUDE_CODE_OAUTH_TOKEN: { header: "authorization", bearer: true },
  ANTHROPIC_API_KEY: { header: "x-api-key", bearer: false },
};

/** Is there a login for Claude Code that a box can use? */
export const hasClaudeKey = (env: NodeJS.ProcessEnv = process.env): boolean => Object.keys(CLAUDE_KEYS).some((name) => env[name]);

/** opencode takes Copilot's token from this variable, and GitHub names a host for each plan */
const COPILOT_TOKEN = "COPILOT_GITHUB_TOKEN";
const COPILOT_HOSTS = ["api.github.com", "api.githubcopilot.com", "*.githubcopilot.com"];

/** Stands in the copied settings for a key that OpenShell cannot pass on */
const LEFT_OUT = "left-out-of-the-sandbox";

/** The variables with the placeholders of the other keys, numbered */
const KEY_VARIABLE = "AGENT_FAB_KEY_";

/** Both as they stand in the settings; they hold no key themselves */
const PLACEHOLDER = new RegExp(`\\$${KEY_VARIABLE}\\d+|\\{env:${KEY_VARIABLE}\\d+\\}|${LEFT_OUT}`, "g");

/** Providers whose models speak Anthropic's API, as pi and opencode know them */
const ANTHROPIC_API = /anthropic|^minimax(-cn)?$|^vercel-ai-gateway$/;

/** The header in which an agent sends a provider's API key; `library`: the npm package or API the settings name */
function apiKeyHeader(provider: string, library: string | undefined): Header {
  const kind = (library ?? provider).toLowerCase();
  if (ANTHROPIC_API.test(kind)) return { header: "x-api-key", bearer: false };
  if (/google(?!-vertex)/.test(kind)) return { header: "x-goog-api-key", bearer: false };
  if (kind.includes("azure")) return { header: "api-key", bearer: false };
  return { header: "authorization", bearer: true };
}

interface ProviderApi {
  /** The libraries (opencode) or APIs (pi) the settings name, also for single models */
  libraries: Set<string>;
  /** pi sends the key once more, in the header Authorization */
  authHeader: boolean;
}

function providerApis(files: Iterable<Record<string, unknown>>): Map<string, ProviderApi> {
  const apis = new Map<string, ProviderApi>();
  for (const root of files) {
    for (const [id, def] of providerEntries(root)) {
      const provider = asRecord(def) ?? {};
      const api = apis.get(id) ?? { libraries: new Set(), authHeader: false };
      apis.set(id, api);
      if (provider.authHeader === true) api.authHeader = true;
      const models = Array.isArray(provider.models) ? provider.models : Object.values(asRecord(provider.models) ?? {});
      for (const each of [provider, ...models].map(asRecord)) {
        const library = [each?.npm, each?.package, each?.api].find((name) => typeof name === "string" && !name.includes("://"));
        if (typeof library === "string") api.libraries.add(library);
      }
    }
  }
  return apis;
}

/** The files in which the agents have their settings, as JSON */
const SETTINGS_FILE = /^(config|opencode|settings|models|mcp|auth)\.jsonc?$/;

/** The parsed settings files of a copied folder; one that cannot be parsed stays out, since a key could hide in it */
function readCopies(dir: string, log: (message: string) => void): Map<string, Record<string, unknown>> {
  const copies = new Map<string, Record<string, unknown>>();
  if (!existsSync(dir)) return copies;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !SETTINGS_FILE.test(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      copies.set(path, asRecord(JSON.parse(readFileSync(path, "utf8"))) ?? {});
    } catch {
      rmSync(path);
      log(`Sandbox: ${entry.name} of the agents' settings stays out of the box: it is not valid JSON`);
    }
  }
  return copies;
}

const writeCopy = (path: string, root: unknown) => writeFileSync(path, `${JSON.stringify(root, null, 2)}\n`);

/** A model server on this Mac is reached under another name; the address keeps its port */
function renameThisMac(node: unknown): void {
  for (const [key, value] of Object.entries(node && typeof node === "object" ? (node as Record<string, unknown>) : {})) {
    if (typeof value !== "string" || !isAddressField(key)) renameThisMac(value);
    // the host as the network rules take it from the address, so that 127.1 is this Mac too
    else if (URL.canParse(value) && isLoopbackHost(new URL(value).hostname)) {
      (node as Record<string, unknown>)[key] = value.replace(/^(https?:\/\/(?:[^/?#@]*@)?)(\[[^\]]*\]|[^/:?#]*)/i, (_all, start: string) => start + HOST_IN_BOX);
    }
  }
}

/** What a command of pi's settings prints, read on the host as pi does; undefined when it fails or prints nothing */
function outputOf(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { timeout: 10_000, env: process.env }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined)).stdin?.end();
  });
}

/** The text without the keys, and without what looks like one */
function withoutKeys(text: string, secrets: readonly string[]): string {
  const parts = text.split(PLACEHOLDER);
  const own = text.match(PLACEHOLDER) ?? [];
  return parts.map((part, index) => replaceParts(part, [...secrets, ...knownKeys(part)], LEFT_OUT) + (own[index] ?? "")).join("");
}

/** The same for every text of a settings file */
function settingsWithoutKeys(node: unknown, secrets: readonly string[]): unknown {
  if (typeof node === "string") return withoutKeys(node, secrets);
  if (Array.isArray(node)) return node.map((entry) => settingsWithoutKeys(entry, secrets));
  return asRecord(node) ? Object.fromEntries(Object.entries(node as object).map(([key, value]) => [key, settingsWithoutKeys(value, secrets)])) : node;
}

/**
 * Looks through all copies for one of the keys, or something that looks like one. Nobody can replace
 * it in a file of another kind, so that stays out; in the settings only the key does.
 */
async function leaveOutFilesWithKeys(home: string, values: readonly string[], log: (message: string) => void): Promise<void> {
  const secrets = values.map((value) => value.replace(/^(Bearer|Basic|Token)\s+/i, "")).filter((value) => value.length > 0);
  const settingsDirs = [opencodeConfigDirForHome(home), piAgentDir(home)];
  const files = (await readdir(home, { withFileTypes: true, recursive: true })).filter((entry) => entry.isFile());
  await forEachOf(files, async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const installed = path.includes("/node_modules/");
    if (installed && secrets.length === 0) return;
    const content = await readFile(path);
    const hasKey = (text: string) => secrets.some((secret) => text.includes(secret)) || (content.length < 1024 ** 2 && hasKnownKey(text));
    if (installed ? !secrets.some((secret) => content.includes(secret)) : !hasKey(content.toString("utf8").replace(PLACEHOLDER, "\n"))) return;
    const name = relative(home, path);
    if (settingsDirs.includes(entry.parentPath) && SETTINGS_FILE.test(entry.name)) {
      const settings = settingsWithoutKeys(JSON.parse(content.toString("utf8")), secrets);
      if (!hasKey(JSON.stringify(settings).replace(PLACEHOLDER, "\n"))) {
        writeCopy(path, settings);
        return log(`Sandbox: a key in a text of ${name} stays out of the box`);
      }
    }
    rmSync(path);
    log(`Sandbox: the file ${name} stays out of the box: a key stands in it`);
  });
}

/** The person's choice: a value that is only a variable in sandboxEnv, which every process of the box may read */
function isPassedOn(text: string, names: readonly string[]): boolean {
  const [, opencode, braced, plain] = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\{env:([^}]*)\}|\$\{(\w+)\}|\$(\w+))$/i.exec(text) ?? [];
  return names.includes((opencode ?? braced ?? plain ?? "").trim());
}

type SettingsRun = Pick<SandboxRun, "prepareHome" | "log" | "agentNetworks" | "sandboxEnv">;

/** The keys of a home while it is prepared */
class Keys {
  readonly all: BoxKey[] = [];
  /** Every key that was seen, also one that stays out: none may stand in another file */
  readonly seen: string[] = [];
  private readonly apis: Record<SettingsSource, Map<string, ProviderApi>>;

  constructor(apis: Record<SettingsSource, Map<string, ProviderApi>>) {
    this.apis = apis;
  }

  /** Returns the variable that holds the key's placeholder in the box */
  add(value: string, header: Header, hosts: readonly SettingsHost[], envName?: string): string {
    const key = { value, ...header, hosts: hosts.map(({ host, ...more }) => ({ port: 443, host: isLoopbackHost(host) ? HOST_IN_BOX : host, ...more })) };
    const same = this.all.find(({ envName: _, ...other }) => JSON.stringify(other) === JSON.stringify(key));
    if (same && !envName) return same.envName;
    const name = envName ?? `${KEY_VARIABLE}${this.all.length + 1}`;
    this.all.push({ envName: name, ...key });
    return name;
  }

  /** The one header in which the agent sends the provider's API key; undefined when it is not known or there are several */
  headerFor(source: SettingsSource, provider: string, value = ""): Header | undefined {
    // pi recognizes a subscription's token by how it begins, and a placeholder begins in another way
    if (source === "pi" && value.includes("sk-ant-oat")) return undefined;
    const { libraries = new Set<string>(), authHeader = false } = this.apis[source].get(provider) ?? {};
    const headers = (libraries.size > 0 ? [...libraries] : [undefined]).map((library) => apiKeyHeader(provider, library));
    if (authHeader) headers.push({ header: "authorization", bearer: true });
    return headers.every(({ header }) => header === headers[0]!.header) ? headers[0] : undefined;
  }

  /** Why OpenShell cannot pass this key on, or the header it puts it in */
  placeOf({ path, part, provider, source, hosts, value }: SettingsSecretOccurrence): string | Header {
    const name = String(path.at(-1));
    const parents = path.slice(0, -1);
    if (part) return /url$|^api$/i.test(name) ? "it is sent in the address" : "it stands in a command or a text, and only the program knows where it is sent";
    if (parents.some(isEnvName)) return "it is a variable, and only the program that gets it knows where it is sent";
    if (parents.some((parent) => /body$/i.test(String(parent)))) return "it is sent in the body";
    let header: Header | undefined;
    if (/headers$/i.test(String(parents.at(-1)))) header = { header: name, bearer: false };
    else if (provider.startsWith("mcp.")) header = undefined;
    else if (/^api[-_]?key$/i.test(name) || (source === "pi" && name === "key")) header = this.headerFor(source, provider, value);
    else if (/^auth[-_]?token$/i.test(name)) header = { header: "authorization", bearer: true };
    if (!header) return "it is not known to be sent in one header";
    if (hosts.length === 0) return "the host it belongs to is not known";
    if (provider.startsWith("mcp.") && hosts.some(({ host }) => isLoopbackHost(host))) return "its MCP server is on this computer, where a box reaches model servers only";
    return header;
  }
}

type SettingsLog = (message: string) => void;

/** Puts a placeholder in place of each key in the copied settings, or leaves it out */
async function replaceSettingsKeys(run: SettingsRun, home: string, keys: Keys, log: SettingsLog): Promise<void> {
  const { occurrences } = collectSettingsSecrets({ home });
  const outputs = new Map<string, Promise<string | undefined>>();
  const placeholders = new Map<SettingsSecretOccurrence, string>();
  for (const occurrence of occurrences) {
    const { source, path, hosts, command, rawValue } = occurrence;
    const what = `${source}'s key ${path.join(".")}`;
    const leaveOut = (why: string) => {
      placeholders.set(occurrence, LEFT_OUT);
      log(`Sandbox: ${what} stays out of the box: ${why}`);
    };
    const logDummy = () => {
      // a word such as lm-studio is meant for a server on this Mac
      const outside = hosts.filter(({ host }) => !isLoopbackHost(host)).map(({ host }) => host);
      if (hosts.length === 0 || outside.length > 0) log(`Sandbox: ${what} is short or a common word, so it is taken for a dummy and can be read in the box${outside.length > 0 ? `; it is sent to ${outside.join(", ")}` : ""}`);
    };
    if (isDummyOccurrence(occurrence)) {
      logDummy();
      continue;
    }
    let place = keys.placeOf(occurrence);
    // a command whose key cannot go in anyway does not run
    if (command && typeof place !== "string") {
      const output = await (outputs.get(command) ?? outputs.set(command, outputOf(command)).get(command)!);
      if (!output) {
        leaveOut("its command failed or printed nothing");
        continue;
      }
      occurrence.value = output;
      if (isDummyValue(output)) {
        placeholders.set(occurrence, piLiteral(output));
        logDummy();
        continue;
      }
      place = keys.placeOf(occurrence); // it also depends on the key
    }
    if (occurrence.value && !occurrence.unlikely) keys.seen.push(occurrence.value);
    if (typeof place !== "string") {
      const envName = keys.add(occurrence.value, place, hosts);
      placeholders.set(occurrence, source === "pi" ? `$${envName}` : `{env:${envName}}`);
    } else if (!command && !occurrence.part && isPassedOn(rawValue, run.sandboxEnv ?? [])) placeholders.set(occurrence, rawValue);
    else leaveOut(place);
  }
  hideSettingsSecrets({ home }, occurrences, (occurrence) => placeholders.get(occurrence) ?? LEFT_OUT);
}

/** opencode's logins: an API key goes into the settings, Copilot's token into the variable opencode takes it from */
function addOpencodeLogins(run: SettingsRun, home: string, keys: Keys, log: SettingsLog): void {
  const dir = opencodeConfigDirForHome(home);
  const logins = collectOpencodeLogins({ home });
  if (logins.unreadable) log("Sandbox: opencode's database with its logins cannot be read, so logins made with opencode 2 stay out of the box");
  const files = readCopies(dir, log);
  const configured = new Set([...files.values()].flatMap(providerEntries).flatMap(([id, def]) => (JSON.stringify(def).includes('"apiKey"') ? [id] : [])));
  const apiKeys: Record<string, string> = {};
  for (const { provider, value, hosts } of logins.keys) {
    keys.seen.push(value);
    if (configured.has(provider)) continue; // the settings have their own
    const header = keys.headerFor("opencode", provider);
    if (header && hosts.length > 0) apiKeys[provider] = `{env:${keys.add(value, header, hosts)}}`;
    else log(`Sandbox: opencode's login ${provider} stays out of the box: ${header ? "the host it belongs to is not known" : "it is not known to be sent in one header"}`);
  }
  if (Object.keys(apiKeys).length > 0) addApiKeys(dir, files, apiKeys);
  if (logins.copilot) {
    keys.seen.push(logins.copilot);
    // a run whose models have servers of their own does not open GitHub's hosts
    if (run.agentNetworks?.opencode?.hosts?.includes("api.githubcopilot.com")) {
      keys.add(logins.copilot, { header: "authorization", bearer: true }, COPILOT_HOSTS.map((host) => ({ host })), COPILOT_TOKEN);
    }
  }
  if (logins.others.length > 0) log(`Sandbox: opencode's login for ${logins.others.join(", ")} stays out of the box: it is no API key, and its token has to be renewed`);
}

/** Puts API keys into a settings file of their own, or into one that is there. opencode 2 does not read config.json */
function addApiKeys(dir: string, files: Map<string, Record<string, unknown>>, apiKeys: Record<string, string>): void {
  const paths = ["opencode.json", "opencode.jsonc"].map((name) => join(dir, name));
  const path = paths.find((each) => !files.has(each)) ?? paths[1]!;
  const root = files.get(path) ?? {};
  for (const [id, apiKey] of Object.entries(apiKeys)) {
    // opencode 2 also takes the names of version 1, which knows no others
    const [all, options] = asRecord(root.providers)?.[id] ? ["providers", "settings"] : ["provider", "options"];
    const provider = asRecord(asRecord(root[all])?.[id]);
    root[all] = { ...asRecord(root[all]), [id]: { ...provider, [options]: { ...asRecord(provider?.[options]), apiKey } } };
  }
  writeCopy(path, root);
}

/** pi's logins that are no API key do not go in */
function leaveOutPiLogins(piDir: string, keys: Keys, log: SettingsLog): void {
  const path = join(piDir, "auth.json");
  const root = readCopies(piDir, log).get(path);
  if (!root) return;
  const isKey = ([, login]: [string, unknown]) => asRecord(login)?.type === "api_key";
  const others = Object.entries(root).filter((login) => !isKey(login));
  for (const [, login] of others) keys.seen.push(...[asRecord(login)?.access, asRecord(login)?.refresh].filter((token) => typeof token === "string"));
  writeCopy(path, Object.fromEntries(Object.entries(root).filter(isKey)));
  if (others.length > 0) log(`Sandbox: pi's login for ${others.map(([id]) => id).join(", ")} stays out of the box: it is no API key, and its token has to be renewed`);
}

function addClaudeKeys(run: SettingsRun, home: string, keys: Keys, log: SettingsLog): void {
  const env = hostEnvOf({ home });
  for (const [name, header] of Object.entries(CLAUDE_KEYS)) {
    if (!env[name]) continue;
    keys.seen.push(env[name]);
    keys.add(env[name], header, [{ host: CLAUDE_HOST }], name);
    if (run.sandboxEnv?.includes(name)) log(`Sandbox: ${name} in sandboxEnv does not go into the box as it is, since the run uses Claude Code: every process gets a placeholder that works at ${CLAUDE_HOST} only`);
  }
}

/** Fills the home and returns the keys that belong to it */
async function replaceKeys(run: SettingsRun, home: string, log: SettingsLog): Promise<BoxKey[]> {
  const [opencodeDir, piDir] = [opencodeConfigDirForHome(home), piAgentDir(home)];
  const usesOpencode = existsSync(opencodeDir);
  const keys = new Keys({ opencode: providerApis(readCopies(opencodeDir, log).values()), pi: providerApis(readCopies(piDir, log).values()) });
  leaveOutPiLogins(piDir, keys, log);
  await replaceSettingsKeys(run, home, keys, log);
  if (usesOpencode) addOpencodeLogins(run, home, keys, log);
  if (existsSync(join(home, ".claude"))) addClaudeKeys(run, home, keys, log);
  for (const [path, root] of [...readCopies(opencodeDir, log), ...readCopies(piDir, log)]) {
    if (basename(path) === "mcp.json") continue;
    renameThisMac(root);
    writeCopy(path, root);
  }
  await leaveOutFilesWithKeys(home, keys.seen.filter((value) => !isDummyValue(value)), log);
  return keys.all;
}

export async function prepareBoxSettings(run: SettingsRun): Promise<BoxSettings> {
  const home = mkdtempSync(join(tmpdir(), "agent-fab-settings-"));
  const remove = () => rm(home, { recursive: true, force: true });
  try {
    await run.prepareHome(home);
    // the same words for several keys of a kind stand in the log once
    const said = new Set<string>();
    const log = (message: string) => {
      if (!said.has(message)) run.log?.(message);
      said.add(message);
    };
    return { home, keys: await replaceKeys(run, home, log), remove };
  } catch (err) {
    await remove();
    throw err;
  }
}
