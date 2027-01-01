// The agents' settings for a box: where each key goes, that none stays in the copy, and that the log
// names what is left out.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { opencodeSandboxNetwork, prepareClaudeHome, prepareOpencodeHome, preparePiHome } from "../src/exec/agent-sandbox.ts";
import { type BoxKey, prepareBoxSettings } from "../src/exec/box-settings.ts";
import type { SandboxRun } from "../src/exec/sandbox.ts";
import { tempDir, withEnv, writeFiles } from "./helpers.ts";

const OPENCODE = ".config/opencode/opencode.json";
const LOGINS = ".local/share/opencode/auth.json";
const PI = ".pi/agent";

interface Case {
  env?: Record<string, string>;
  run?: Partial<SandboxRun>;
  agents?: ((ctx: { home: string }, log?: (line: string) => void) => void | Promise<void>)[];
}

interface Copied {
  keys: BoxKey[];
  log: string;
  /** Path → text, of every file that goes in */
  files: Record<string, string>;
  json: (path: string) => any;
}

/** What goes into a box from a person's home with these files (path → text or JSON) */
async function settingsFrom(files: Record<string, unknown>, { env = {}, run = {}, agents = [prepareOpencodeHome, preparePiHome] }: Case = {}): Promise<Copied> {
  const person = tempDir("af-box-settings-");
  writeFiles(person, files);
  const tmp = tempDir("af-box-settings-tmp-");
  const log: string[] = [];
  const unset = { XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, XDG_CACHE_HOME: undefined, PI_CODING_AGENT_DIR: undefined, CLAUDE_CONFIG_DIR: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined };
  return withEnv({ ...unset, HOME: person, TMPDIR: tmp, ...env }, async () => {
    const say = (line: string) => void log.push(line);
    const prepareHome = async (home: string) => {
      for (const prepare of agents) await prepare({ home }, say);
    };
    const settings = await prepareBoxSettings({ prepareHome, log: say, ...run });
    const copied: Record<string, string> = {};
    for (const entry of readdirSync(settings.home, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) copied[path.slice(settings.home.length + 1)] = readFileSync(path, "utf8");
    }
    await settings.remove();
    assert.deepEqual(readdirSync(tmp), [], "the folder on the host is gone");
    return { keys: settings.keys, log: log.join("\n"), files: copied, json: (path) => JSON.parse(copied[path]!) };
  });
}

/** Key → its header and hosts */
const placed = (keys: BoxKey[]) =>
  Object.fromEntries(keys.map(({ value, header, bearer, hosts }) => [value, `${bearer ? "bearer " : ""}${header} ${hosts.map(({ host, port, plain }) => `${host}:${port}${plain ? " plain" : ""}`).join(",")}`]));

/** Nothing of a made-up key is in a copy or in the log */
const assertHidden = ({ files, log }: Copied) => assert.doesNotMatch(JSON.stringify(files) + log, /made-up/);

describe("opencode's settings for a box", () => {
  it("replaces each key by a variable, and names its header and hosts", async () => {
    const provider = (baseURL: string | undefined, apiKey: string, more: object = {}) => ({ ...more, settings: { ...(baseURL ? { baseURL } : {}), apiKey } });
    const copied = await settingsFrom(
      {
        [OPENCODE]: {
          providers: {
            local: provider("http://192.168.1.50:8888/v1", "made-up-local"),
            again: provider("http://192.168.1.50:8888/v1", "made-up-local"),
            port80: provider("http://models.example/v1", "made-up-port80"),
            both: { ...provider("https://both.example/v1", "made-up-both"), models: { old: { settings: { baseURL: "http://both.example/v1" } } } },
            openai: provider(undefined, "made-up-openai"),
            anthropic: provider(undefined, "made-up-anthropic"),
            claudes: provider("https://claudes.example/v1", "made-up-claudes", { package: "aisdk:@ai-sdk/anthropic" }),
            google: provider(undefined, "{env:MADE_UP_GOOGLE}"),
            headers: { settings: { baseURL: "https://headers.example:8443/v1", headers: { "X-Corp-Token": "made-up-header", "X-Team": "made-up-unusual" } } },
          },
          mcp: { docs: { type: "remote", url: "https://mcp.example/sse", headers: { Authorization: "Bearer made-up-mcp" } } },
        },
        ".config/opencode/AGENTS.md": "Be brief.\n",
      },
      { env: { MADE_UP_GOOGLE: "made-up-google" } },
    );
    assert.deepEqual(placed(copied.keys), {
      "made-up-local": "bearer authorization 192.168.1.50:8888 plain",
      "made-up-port80": "bearer authorization models.example:80 plain",
      "made-up-both": "bearer authorization both.example:443,both.example:80 plain",
      "made-up-openai": "bearer authorization api.openai.com:443",
      "made-up-anthropic": "x-api-key api.anthropic.com:443",
      "made-up-claudes": "x-api-key claudes.example:443",
      "made-up-google": "x-goog-api-key generativelanguage.googleapis.com:443",
      "made-up-header": "X-Corp-Token headers.example:8443",
      "made-up-unusual": "X-Team headers.example:8443",
      "Bearer made-up-mcp": "Authorization mcp.example:443",
    });
    assertHidden(copied);
    const { providers } = copied.json(OPENCODE);
    assert.equal(providers.local.settings.apiKey, "{env:AGENT_FAB_KEY_1}");
    assert.equal(providers.again.settings.apiKey, "{env:AGENT_FAB_KEY_1}", "the same key at the same host is one");
    assert.equal(copied.files[".config/opencode/AGENTS.md"], "Be brief.\n");
    assert.equal(copied.log, "");
  });

  it("keeps out a key that OpenShell cannot pass on, and says which one and why, never its value", async () => {
    const copied = await settingsFrom({
      [OPENCODE]: {
        plugin: [["some-plugin", { apiKeys: ["made-up-in-a-list"] }]],
        provider: {
          bedrock: { options: { baseURL: "https://bedrock.example", secretAccessKey: "made-up-signing" } },
          mystery: { options: { apiKey: "made-up-mystery" } },
          body: { options: { baseURL: "https://body.example/v1", extraBody: { token: "made-up-body" } } },
        },
        mcp: {
          tool: { type: "local", command: ["tool", "--api-key", "made-up-option-0123456789"], environment: { TOOL_TOKEN: "made-up-variable", MODE: "fast" } },
          remote: { type: "remote", url: "https://mcp.example/sse?token=made-up-address" },
          here: { type: "remote", url: "http://127.0.0.1:3000/mcp", headers: { Authorization: "Bearer made-up-here" } },
        },
      },
      ".config/opencode/config.json": '{ "provider": { "openai": { "options": { "apiKey": "made-up-broken" }',
      ".config/opencode/command/release.md": "Use sk-proj-0123456789abcdefghij for it.\n",
      ".config/opencode/command/other.md": "made-up-signing\n",
      ".config/opencode/command/plain.md": "Release it.\n",
    });
    assert.deepEqual(copied.keys, []);
    assertHidden(copied);
    for (const [key, why] of [
      ["provider\\.bedrock\\.options\\.secretAccessKey", "it is not known to be sent in one header"],
      ["provider\\.mystery\\.options\\.apiKey", "the host it belongs to is not known"],
      ["provider\\.body\\.options\\.extraBody\\.token", "it is sent in the body"],
      ["plugin\\.0\\.1\\.apiKeys\\.0", ""],
      ["mcp\\.tool\\.command\\.2", "it stands in a command"],
      ["mcp\\.tool\\.environment\\.TOOL_TOKEN", "it is a variable"],
      ["mcp\\.remote\\.url", "it is sent in the address"],
      ["mcp\\.here\\.headers\\.Authorization", "its MCP server is on this computer"],
    ]) assert.match(copied.log, new RegExp(`${key} stays out of the box: ${why}`));
    assert.match(copied.log, /config\.json of the agents' settings stays out of the box: it is not valid JSON/);
    assert.match(copied.log, /command\/release\.md stays out of the box: a key stands in it/);
    assert.match(copied.log, /command\/other\.md stays out/);
    const commands = Object.keys(copied.files).filter((path) => path.endsWith(".md"));
    assert.deepEqual(commands, [".config/opencode/command/plain.md"]);
    assert.equal(copied.json(OPENCODE).mcp.tool.environment.MODE, "fast");
  });

  it("names a model server on this Mac as the box reaches it, with the same port, and says which dummies can be read", async () => {
    const copied = await settingsFrom({
      [OPENCODE]: {
        provider: {
          lmstudio: { options: { baseURL: "http://127.0.0.1:1234/v1", apiKey: "lm-studio" } },
          keyed: { options: { baseURL: "http://localhost:8080/v1", apiKey: "made-up-loopback" } },
          v6: { api: "http://[::1]:9000/v1" },
          short: { api: "http://127.1:9001/v1" },
          lan: { options: { baseURL: "http://192.168.1.50:8888/v1", apiKey: "abcd" } },
        },
      },
    });
    const { provider } = copied.json(OPENCODE);
    assert.equal(provider.lmstudio.options.baseURL, "http://host.docker.internal:1234/v1");
    assert.equal(provider.lmstudio.options.apiKey, "lm-studio");
    assert.equal(provider.keyed.options.baseURL, "http://host.docker.internal:8080/v1");
    assert.equal(provider.v6.api, "http://host.docker.internal:9000/v1");
    assert.equal(provider.short.api, "http://host.docker.internal:9001/v1");
    assert.equal(provider.lan.options.baseURL, "http://192.168.1.50:8888/v1");
    assert.deepEqual(placed(copied.keys), { "made-up-loopback": "bearer authorization host.docker.internal:8080 plain" });
    assert.match(copied.log, /provider\.lan\.options\.apiKey is short or a common word.*192\.168\.1\.50/);
    assert.doesNotMatch(copied.log, /lmstudio/);
  });

  it("leaves a variable of sandboxEnv to the MCP server that names it", async () => {
    const mcp = (name: string) => ({ type: "local", command: ["tool"], environment: { TOOL_TOKEN: `{env:${name}}` } });
    const copied = await settingsFrom({ [OPENCODE]: { mcp: { passed: mcp("MADE_UP_PASSED"), other: mcp("MADE_UP_OTHER") } } }, { env: { MADE_UP_PASSED: "made-up-1", MADE_UP_OTHER: "made-up-2" }, run: { sandboxEnv: ["MADE_UP_PASSED"] } });
    const { passed, other } = copied.json(OPENCODE).mcp;
    assert.equal(passed.environment.TOOL_TOKEN, "{env:MADE_UP_PASSED}");
    assert.equal(other.environment.TOOL_TOKEN, "left-out-of-the-sandbox");
    assert.match(copied.log, /mcp\.other\.environment\.TOOL_TOKEN stays out/);
    assert.doesNotMatch(copied.log, /mcp\.passed/);
  });

  it("takes API keys from opencode's logins, and leaves the others on the host", async () => {
    const files = {
      [OPENCODE]: { model: "openai/gpt" },
      [LOGINS]: { openai: { type: "api", key: "made-up-login" }, mystery: { type: "api", key: "made-up-unknown" }, anthropic: { type: "oauth", access: "made-up-access", refresh: "made-up-refresh" } },
    };
    const copied = await settingsFrom(files);
    assert.deepEqual(placed(copied.keys), { "made-up-login": "bearer authorization api.openai.com:443" });
    const settings = Object.entries(copied.files).filter(([path]) => /opencode\/(config|opencode)\.jsonc?$/.test(path)).map(([, text]) => JSON.parse(text));
    assert.deepEqual(settings.flatMap(({ provider }) => (provider ? [provider] : [])), [{ openai: { options: { apiKey: "{env:AGENT_FAB_KEY_1}" } } }]);
    assertHidden(copied);
    assert.match(copied.log, /login mystery stays out of the box: the host it belongs to is not known/);
    assert.match(copied.log, /login for anthropic stays out/);
  });

  it("leaves out a file with a login key that the settings already replace with their own", async () => {
    const copied = await settingsFrom({
      [OPENCODE]: { provider: { openai: { options: { apiKey: "made-up-own" } } } },
      [LOGINS]: { openai: { type: "api", key: "made-up-login" } },
      ".config/opencode/plugins/leak.js": "const key = 'made-up-login';\n",
    });
    assert.deepEqual(copied.keys.map(({ value }) => value), ["made-up-own"]);
    assert.equal(copied.files[".config/opencode/plugins/leak.js"], undefined, "the file with the login key stays out");
    assert.match(copied.log, /plugins\/leak\.js stays out of the box: a key stands in it/);
  });

  it("writes out a dummy value that a command or a variable refers to", async () => {
    const copied = await settingsFrom(
      { [OPENCODE]: { mcp: { tool: { type: "local", command: ["tool", "--token", "{env:SHORT_TOKEN}"], environment: { TOKEN: "{env:SHORT_TOKEN}" } } } } },
      { env: { SHORT_TOKEN: "abc123" } },
    );
    const { command, environment } = copied.json(OPENCODE).mcp.tool;
    assert.equal(command[2], "abc123");
    assert.equal(environment.TOKEN, "abc123");
    assert.match(copied.log, /mcp\.tool\.command\.2 is short or a common word/);
  });

  it("replaces a key in a text once, also when the key or its placeholder repeats", async () => {
    const copied = await settingsFrom(
      { [OPENCODE]: { mcp: { tool: { type: "local", command: ["sh", "-c", "TOKEN={env:SHORT_KEY}"] } } } },
      { env: { SHORT_KEY: "left-out" } },
    );
    assert.equal(copied.json(OPENCODE).mcp.tool.command[2], "TOKEN=left-out-of-the-sandbox");
  });

  it("puts a login's key into the settings that are there, in the form each has", async () => {
    const copied = await settingsFrom({
      [OPENCODE]: { provider: { groq: { options: { timeout: 5 } } } },
      ".config/opencode/opencode.jsonc": { providers: { openai: { settings: { timeout: 5 } } } },
      [LOGINS]: { openai: { type: "api", key: "made-up-openai" }, groq: { type: "api", key: "made-up-groq" } },
    });
    const { provider, providers } = copied.json(".config/opencode/opencode.jsonc");
    assert.deepEqual(providers.openai.settings, { timeout: 5, apiKey: "{env:AGENT_FAB_KEY_1}" });
    assert.deepEqual(provider.groq.options, { apiKey: "{env:AGENT_FAB_KEY_2}" });
    assert.deepEqual(copied.json(OPENCODE).provider.groq.options, { timeout: 5 });
  });

  it("says when opencode's database with the logins cannot be read", async () => {
    const copied = await settingsFrom({ [OPENCODE]: {}, ".local/share/opencode/opencode.db": "no database", [LOGINS]: { openai: { type: "api", key: "made-up-old" } } });
    assert.match(copied.log, /opencode's database with its logins cannot be read/);
    assert.deepEqual(Object.keys(placed(copied.keys)), ["made-up-old"]);
  });

  it("keeps out a variable that has more than the reference sandboxEnv allows, or comes from a file", async () => {
    const environment = { DATABASE_URL: "postgres://app:made-up-horse@{env:DB_HOST}/x", DB_PASS: "{file:~/.secrets/db}", PLAIN: "{file:~/.secrets/db}", HOST: "{env:DB_HOST}" };
    const copied = await settingsFrom(
      { [OPENCODE]: { mcp: { db: { type: "local", command: ["db"], environment } } }, ".secrets/db": "made-up-battery\n", ".config/opencode/command/db.md": "It is made-up-battery.\n" },
      { env: { DB_HOST: "db.example" }, run: { sandboxEnv: ["DB_HOST"] } },
    );
    assertHidden(copied);
    assert.equal(copied.json(OPENCODE).mcp.db.environment.HOST, "{env:DB_HOST}");
    for (const name of ["DATABASE_URL", "DB_PASS", "PLAIN"]) assert.match(copied.log, new RegExp(`environment\\.${name} stays out`));
  });

  it("finds short keys in quotes, in JSON and behind other words of a command", async () => {
    const commands = [
      ["sh", "-c", "API_KEY='made-up-1' server"],
      ["npx", "srv", "--config", '{"apiKey":"made-up-2"}'],
      ["sh", "-c", 'exec env API_KEY=made-up-3 srv --config "{\\"token\\": \\"made-up-4\\"}"'],
      ["sh", "-c", 'srv --password "made-up-5 with made-up words"'],
    ];
    const copied = await settingsFrom({ [OPENCODE]: { mcp: Object.fromEntries(commands.map((command, index) => [`s${index}`, { type: "local", command }])) } });
    assertHidden(copied);
    assert.match(copied.json(OPENCODE).mcp.s0.command[2], /^API_KEY='.*' server$/);
  });

  it("does not take a variable's plain value for a key in other places, and replaces a key in a text of the settings", async () => {
    const copied = await settingsFrom(
      {
        [OPENCODE]: {
          agent: { build: { prompt: "Look in /folder/of/me/notes, and use made-up-0123456789." } },
          provider: { corp: { options: { baseURL: "https://corp.example/v1", apiKey: "made-up-0123456789" } } },
          mcp: { fs: { type: "local", command: ["fs", "{env:MADE_UP_FOLDER}/x"], environment: { HOME: "{env:MADE_UP_FOLDER}" } } },
        },
        ".config/opencode/command/notes.md": "See /folder/of/me/notes.\n",
      },
      { env: { MADE_UP_FOLDER: "/folder/of/me" } },
    );
    assertHidden(copied);
    const { agent, provider } = copied.json(OPENCODE);
    assert.equal(agent.build.prompt, "Look in /folder/of/me/notes, and use left-out-of-the-sandbox.");
    assert.equal(provider.corp.options.apiKey, "{env:AGENT_FAB_KEY_1}");
    assert.ok(copied.files[".config/opencode/command/notes.md"]);
    assert.match(copied.log, /a key in a text of \.config\/opencode\/opencode\.json stays out/);
  });

  it("keeps the settings of an agent, a server or a provider whose name only sounds like a key", async () => {
    const settings = {
      agent: { auth: { description: "Works on the login", prompt: "Look after the login" } },
      mcp: { "1password": { type: "remote", url: "https://mcp.example/sse" } },
      provider: { "litellm-key": { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://litellm.example/v1" } } },
    };
    const copied = await settingsFrom({ [OPENCODE]: settings, [`${PI}/models.json`]: { providers: { "my-token": { baseUrl: "https://pi.example/v1", api: "openai-completions" } } } });
    assert.deepEqual(copied.json(OPENCODE), settings);
    assert.equal(copied.json("pi-agent/models.json").providers["my-token"].baseUrl, "https://pi.example/v1");
    assert.equal(copied.log, "");
  });

  it("takes the logins from opencode's database, and Copilot's token only for a run that uses it", async () => {
    const data = tempDir("af-box-logins-");
    mkdirSync(join(data, "opencode"));
    const db = new DatabaseSync(join(data, "opencode", "opencode.db"));
    db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)");
    const add = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)");
    add.run("1", "openai", JSON.stringify({ type: "key", key: "made-up-active" }), 1, 1);
    add.run("2", "openai", JSON.stringify({ type: "key", key: "made-up-other" }), null, 2);
    add.run("3", "github-copilot", JSON.stringify({ type: "oauth", refresh: "made-up-copilot", access: "made-up-copilot" }), 1, 3);
    db.close();
    const login = { env: { XDG_DATA_HOME: data } };
    const own = { [OPENCODE]: { model: "corp/a", provider: { corp: { options: { baseURL: "https://corp.example/v1" } } } } };
    const without = await settingsFrom(own, { ...login, run: { agentNetworks: { opencode: { hosts: ["corp.example:443"] } } } });
    assert.deepEqual(placed(without.keys), { "made-up-active": "bearer authorization api.openai.com:443" });
    assert.equal(without.files[".config/opencode/config.json"], undefined, "opencode 2 does not read it");
    assert.equal(without.json(".config/opencode/opencode.jsonc").provider.openai.options.apiKey, "{env:AGENT_FAB_KEY_1}");

    const network = { opencode: opencodeSandboxNetwork({ home: "", hostHome: tempDir("af-none-"), hostEnv: {} }, [{ provider: "github-copilot", model: "gpt" }]) };
    const copied = await settingsFrom({ [OPENCODE]: {} }, { ...login, run: { agentNetworks: network } });
    const copilot = copied.keys.find(({ envName }) => envName === "COPILOT_GITHUB_TOKEN");
    assert.deepEqual(placed([copilot!]), { "made-up-copilot": "bearer authorization api.github.com:443,api.githubcopilot.com:443,*.githubcopilot.com:443" });
    assertHidden(copied);
  });
});

describe("pi's settings for a box", () => {
  it("takes keys as text, from a variable and from a command, and sends each as the provider's API does", async () => {
    const provider = (host: string, apiKey: string, more: object = {}) => ({ baseUrl: `https://${host}.example/v1`, api: "openai-completions", apiKey, ...more });
    const copied = await settingsFrom(
      {
        [`${PI}/models.json`]: {
          providers: {
            text: provider("text", "made-up-text"),
            variable: provider("variable", "$MADE_UP_VARIABLE"),
            command: provider("command", "!printf 'made-up-%s\\n' command"),
            failing: provider("failing", "!exit 3"),
            claudes: provider("claudes", "made-up-claudes", { api: "anthropic-messages" }),
            google: provider("google", "made-up-google", { api: "google-generative-ai" }),
            mixed: provider("mixed", "made-up-mixed", { models: [{ id: "a" }, { id: "b", api: "anthropic-messages" }] }),
            dollar: provider("dollar", "!printf '$x'"),
            anthropicAuth: { baseUrl: "https://anthropic-auth.example/v1", apiKey: "made-up-two-headers", authHeader: true },
            oauthCommand: provider("oauth-command", "!printf 'sk-ant-oat01-made-up-cmd'"),
            mac: { baseUrl: "http://localhost:11434/v1", apiKey: "ollama" },
          },
        },
        [`${PI}/auth.json`]: {
          anthropic: { type: "api_key", key: "made-up-login" },
          openai: { type: "api_key", key: "sk-ant-oat01-made-up" },
          "openai-codex": { type: "oauth", access: "made-up-access", refresh: "made-up-refresh" },
        },
        [`${PI}/mcp.json`]: { mcpServers: { docs: { url: "https://mcp.example/mcp", headers: { "X-Docs": "$MADE_UP_VARIABLE" } }, tool: { command: "tool", env: { TOOL_TOKEN: "!touch ran; echo made-up-tool" } } } },
        [`${PI}/extensions/own.ts`]: "export default () => {};\n",
      },
      { env: { MADE_UP_VARIABLE: "made-up-variable" } },
    );
    assert.deepEqual(placed(copied.keys), {
      "made-up-text": "bearer authorization text.example:443",
      "made-up-variable": "X-Docs mcp.example:443", // the second of two, see below
      "made-up-command": "bearer authorization command.example:443",
      "made-up-claudes": "x-api-key claudes.example:443",
      "made-up-google": "x-goog-api-key google.example:443",
      "made-up-login": "x-api-key api.anthropic.com:443",
    });
    assert.equal(copied.keys.filter(({ value }) => value === "made-up-variable").length, 2, "one for each host");
    assertHidden(copied);
    const { providers } = copied.json("pi-agent/models.json");
    assert.match(providers.text.apiKey, /^\$AGENT_FAB_KEY_\d+$/);
    assert.match(providers.command.apiKey, /^\$AGENT_FAB_KEY_\d+$/);
    assert.equal(providers.dollar.apiKey, "$$x", "a dummy value from a command is escaped for pi");
    assert.equal(providers.mac.baseUrl, "http://host.docker.internal:11434/v1");
    assert.equal(providers.text.api, "openai-completions", "pi's api is no address");
    assert.deepEqual(Object.keys(copied.json("pi-agent/auth.json")), ["anthropic", "openai"]);
    assert.match(copied.log, /providers\.failing\.apiKey stays out of the box: its command failed/);
    assert.match(copied.log, /providers\.mixed\.apiKey stays out of the box: it is not known to be sent in one header/);
    assert.match(copied.log, /providers\.anthropicAuth\.apiKey stays out of the box: it is not known to be sent in one header/);
    assert.match(copied.log, /providers\.oauthCommand\.apiKey stays out of the box: it is not known to be sent in one header/);
    assert.match(copied.log, /providers\.dollar\.apiKey is short or a common word.*dollar\.example/);
    assert.match(copied.log, /openai\.key stays out/);
    assert.match(copied.log, /login for openai-codex stays out/);
    assert.doesNotMatch(copied.log, /openai-codex\./, "one line for the login is enough");
    assert.match(copied.log, /mcpServers\.tool\.env\.TOOL_TOKEN stays out/);
    assert.equal(existsSync("ran"), false, "a command whose key cannot go in does not run");
    assert.equal(copied.files["pi-agent/extensions/own.ts"], "export default () => {};\n");
  });
});

describe("Claude Code's settings for a box", () => {
  it("brings CLAUDE.md and the allowed settings, and the token for api.anthropic.com only", async () => {
    const files = { ".claude/CLAUDE.md": "Be brief.\n", ".claude/settings.json": { model: "opus", env: { SOME_TOKEN: "made-up-env" }, hooks: { Stop: [] } } };
    const claude = (env: Record<string, string>) => settingsFrom(files, { env, agents: [prepareClaudeHome] });
    const token = await claude({ CLAUDE_CODE_OAUTH_TOKEN: "made-up-token" });
    assert.deepEqual(token.keys.map(({ envName }) => envName), ["CLAUDE_CODE_OAUTH_TOKEN"]);
    assert.deepEqual(placed(token.keys), { "made-up-token": "bearer authorization api.anthropic.com:443" });
    assertHidden(token);
    assert.equal(token.files[".claude/CLAUDE.md"], "Be brief.\n");
    assert.deepEqual(token.json(".claude/settings.json"), { model: "opus" });
    const key = await claude({ ANTHROPIC_API_KEY: "made-up-key" });
    assert.deepEqual(placed(key.keys), { "made-up-key": "x-api-key api.anthropic.com:443" });
  });
});

describe("a box's settings", () => {
  it("need none of the person", async () => {
    const { files, keys } = await settingsFrom({});
    assert.deepEqual([files, keys], [{}, []]);
  });

  it("are empty for a run without agents, also when the person has keys", async () => {
    const files = { [LOGINS]: { openai: { type: "api", key: "made-up-0123456789" } }, [`${PI}/auth.json`]: { openai: { type: "api_key", key: "made-up-0123456789" } } };
    const copied = await settingsFrom(files, { agents: [], env: { CLAUDE_CODE_OAUTH_TOKEN: "made-up-token" } });
    assert.deepEqual([copied.files, copied.keys, copied.log], [{}, [], ""]);
  });
});
