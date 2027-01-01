import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { prepareOpencodeHome, preparePiHome } from "../src/exec/agent-sandbox.ts";
import { collectSettingsSecrets, hideSettingsSecrets, isDummyOccurrence, type SettingsSecretsPlan } from "../src/exec/settings-secrets.ts";
import { tempDir, withEnv, writeFiles } from "./helpers.ts";

const OPENCODE = ".config/opencode";
const PI = ".pi/agent";

/** On Linux OpenCode.json is another file than opencode.json, which opencode does not read */
const SKIP_CASE_SENSITIVE = (() => {
  const dir = tempDir("agent-fab-letter-case-");
  writeFileSync(join(dir, "Name"), "");
  return existsSync(join(dir, "name")) ? false : "the file system tells upper and lower case apart";
})();

interface PrivateHome {
  home: string;
  hostHome: string;
  /** Find the keys and write the copies with placeholders, as a sandbox provider does */
  hide: () => SettingsSecretsPlan;
  /** The text of a copy in the private home */
  copy: (path: string) => string;
}

/** A person's home with these settings (path → text or JSON), prepared as a run's private home */
async function privateHome(files: Record<string, unknown>): Promise<PrivateHome> {
  const hostHome = tempDir("agent-fab-secrets-host-");
  writeFiles(hostHome, files);
  const home = tempDir("agent-fab-secrets-private-");
  const ctx = { home, hostHome, hostEnv: { HOME: hostHome } };
  await prepareOpencodeHome(ctx);
  await preparePiHome(ctx);
  return {
    home,
    hostHome,
    hide: () => {
      const plan = collectSettingsSecrets(ctx);
      hideSettingsSecrets(ctx, plan.occurrences, (occurrence) => `placeholder-${plan.occurrences.indexOf(occurrence)}`);
      return plan;
    },
    copy: (path) => readFileSync(join(home, path), "utf8"),
  };
}

/** The hosts each found key may be sent to, without the dummies */
function hostsByKey(plan: SettingsSecretsPlan): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const occurrence of plan.occurrences) {
    if (!isDummyOccurrence(occurrence)) out[occurrence.value] = occurrence.hosts.map(({ host, port }) => (port ? `${host}:${port}` : host));
  }
  return out;
}

describe("collectSettingsSecrets", () => {
  it("gives a key the host of its provider's base URL, else the provider's known host, else none", async () => {
    const { hide } = await privateHome({
      [`${PI}/models.json`]: {
        providers: {
          local: { baseUrl: "http://192.168.1.50:8888/v1", apiKey: "pi-local-key-0123456789" },
          anthropic: { apiKey: "pi-anthropic-key-0123456789" },
          mystery: { apiKey: "pi-mystery-key-0123456789" },
        },
      },
      [`${PI}/auth.json`]: { anthropic: { type: "api_key", key: "pi-login-0123456789" } },
      [`${OPENCODE}/opencode.jsonc`]: `{
        // the person's settings
        "providers": {
          "openai": { "settings": { "apiKey": "oc-openai-key-0123456789" } },
          "apiV1": { "api": "https://api-v1.example/v1", "settings": { "apiKey": "oc-api-v1-key-0123456789" } },
          "cross": { "settings": { "apiKey": "oc-cross-key-0123456789" } },
        },
      }`,
      [`${OPENCODE}/config.json`]: { providers: { cross: { settings: { baseURL: "https://cross.example/v1" } } } },
    });
    assert.deepEqual(hostsByKey(hide()), {
      "pi-local-key-0123456789": ["192.168.1.50:8888"],
      "pi-anthropic-key-0123456789": ["api.anthropic.com"],
      "pi-mystery-key-0123456789": [],
      "pi-login-0123456789": ["api.anthropic.com"],
      "oc-openai-key-0123456789": ["api.openai.com"],
      "oc-api-v1-key-0123456789": ["api-v1.example"],
      "oc-cross-key-0123456789": ["cross.example"],
    });
  });

  it("gives a provider's keys also the hosts of its models' own base URLs", async () => {
    const { hide } = await privateHome({
      [`${PI}/models.json`]: {
        providers: {
          corp: {
            baseUrl: "http://192.168.1.50:8888/v1",
            apiKey: "corp-key-0123456789",
            headers: { "x-corp-token": "Bearer corp-header-0123456789" },
            models: [{ id: "a" }, { id: "b", baseUrl: "http://host.local:9000/v1" }],
          },
          onlyModels: { apiKey: "models-only-key-0123456789", models: [{ id: "a", baseUrl: "https://m1.example/v1" }, { id: "b", baseUrl: "https://m2.example/v1" }] },
          other: { baseUrl: "https://other.example/v1", apiKey: "other-key-0123456789" },
        },
      },
    });
    assert.deepEqual(hostsByKey(hide()), {
      "corp-key-0123456789": ["192.168.1.50:8888", "host.local:9000"],
      "Bearer corp-header-0123456789": ["192.168.1.50:8888", "host.local:9000"],
      "models-only-key-0123456789": ["m1.example", "m2.example"],
      "other-key-0123456789": ["other.example"],
    });
  });

  it("gives MCP headers the host of their url, and finds the keys among the variables of a server", async () => {
    const localEnv = "local-env-value-0123456789";
    const { hide, copy } = await privateHome({
      [`${OPENCODE}/opencode.json`]: {
        mcp: {
          remote: { type: "remote", url: "https://mcp-v1.example/sse", headers: { Authorization: "Bearer MCP1-0123456789" } },
          servers: {
            corp: { type: "remote", url: "https://mcp-v2.example/x", headers: { Authorization: "Bearer MCP2-0123456789" } },
            local: { type: "local", command: ["node", "server.js"], environment: { API_KEY: localEnv, MODE: "production-0123456789" } },
          },
        },
      },
      [`${PI}/mcp.json`]: {
        mcpServers: {
          docs: { url: "https://mcp.pi.example/mcp", bearerToken: "PIMCP-0123456789", headers: { Authorization: "Bearer ${DOCS_TOKEN}", Accept: "application/json" } },
          local: { command: "node", args: ["server.js"], env: { API_KEY: localEnv } },
        },
      },
    });
    const plan = hide();
    assert.deepEqual(hostsByKey(plan), {
      "Bearer MCP1-0123456789": ["mcp-v1.example"],
      "Bearer MCP2-0123456789": ["mcp-v2.example"],
      "PIMCP-0123456789": ["mcp.pi.example"],
      [localEnv]: [],
    });
    const opencode = copy(`${OPENCODE}/opencode.json`);
    const pi = copy("pi-agent/mcp.json");
    assert.doesNotMatch(opencode + pi, /MCP1-|MCP2-|PIMCP-|local-env-value/);
    assert.equal(JSON.parse(opencode).mcp.servers.local.environment.MODE, "production-0123456789", "a variable that is no key stays");
    assert.ok(pi.includes("Bearer ${DOCS_TOKEN}"), "pi's reference to a variable stays as it is");
  });

  it("finds keys in lists, in a server's command and address, and in headers whatever their name", async () => {
    const { hide, copy } = await privateHome({
      [`${OPENCODE}/opencode.json`]: {
        providers: { corp: { settings: { baseURL: "https://corp.example/v1", headers: { "X-Team": "team-header-0123456789", "User-Agent": "corp-client/1.0" } } } },
        plugin: [["some-plugin", { apiKeys: ["list-key-0123456789"], greeting: "hello-0123456789" }]],
        secrets: { service: "map-key-0123456789" },
        mcp: {
          option: { type: "local", command: ["npx", "-y", "server@1.2.3", "--api-key", "option-0123456789", "--port", "8080"] },
          equals: { type: "local", command: ["server", "--token=equals-0123456789", "/Users/me/a-folder/with-a-long-name-0"] },
          shell: { type: "local", command: ["sh", "-c", "SERVICE_TOKEN=shell-0123456789 server"] },
          header: { type: "local", command: ["npx", "mcp-remote", "https://remote.example", "--header", "X-Corp: header-0123456789"] },
          address: { type: "remote", url: "https://address.example/sse?api_key=address-0123456789&page=2" },
          login: { type: "remote", url: "https://me:password-0123456789@login.example/sse" },
          known: { type: "local", command: ["server", "ghp_0123456789abcdefghijABCDEFGHIJ012345"] },
        },
      },
    });
    hide();
    const text = copy(`${OPENCODE}/opencode.json`);
    assert.doesNotMatch(text, /(team-header|list-key|map-key|option|equals|shell|"X-Corp: header|address|password)-0123456789|ghp_/);
    for (const kept of ["server@1.2.3", "8080", "with-a-long-name-0", "hello-0123456789", "corp-client/1.0", "&page=2", "X-Corp: placeholder-", "@login.example/sse"]) assert.ok(text.includes(kept), `${kept} stays`);
  });

  it("resolves pi's $$ and $! to the value pi sends, and keeps $ in opencode's keys", async () => {
    const { hide, copy } = await privateHome({
      [`${PI}/models.json`]: {
        providers: {
          escaped: { baseUrl: "https://pi.example/v1", apiKey: "pa$$word$!-SECRET" },
          variable: { baseUrl: "https://pi.example/v1", apiKey: "$MY_SECRET_KEY" },
          command: { baseUrl: "https://pi.example/v1", apiKey: "!echo pi-command-key" },
        },
      },
      [`${OPENCODE}/opencode.json`]: { provider: { stripe: { options: { baseURL: "https://oc.example/v1", apiKey: "pa$word-SECRET" } } } },
    });
    const plan = hide();
    // the value of a command is not known yet
    assert.deepEqual(plan.occurrences.flatMap(({ command, value }) => (command ? [[command, value]] : [])), [["echo pi-command-key", ""]]);
    assert.deepEqual(hostsByKey({ occurrences: plan.occurrences.filter(({ command }) => !command) }), { "pa$word!-SECRET": ["pi.example"], "pa$word-SECRET": ["oc.example"] });
    const { providers } = JSON.parse(copy("pi-agent/models.json"));
    assert.match(providers.escaped.apiKey, /^placeholder-/);
    assert.equal(providers.variable.apiKey, "$MY_SECRET_KEY", "a variable the host does not have stays");
    assert.match(providers.command.apiKey, /^placeholder-/);
  });
});

describe("hideSettingsSecrets", () => {
  it("does not look up {file:~/...} in the current folder when HOME is not set", async () => {
    const root = tempDir("agent-fab-no-home-");
    const before = process.cwd();
    try {
      const home = join(root, "private");
      const config = join(root, "config", "opencode");
      const work = join(root, "work");
      for (const dir of [home, config, work]) mkdirSync(dir, { recursive: true });
      const name = "agent-fab-test-not-in-any-home.txt";
      writeFileSync(join(work, name), "text of the current folder");
      writeFileSync(
        join(config, "opencode.json"),
        JSON.stringify({
          username: `{file:~/${name}}`,
          provider: { acme: { options: { baseURL: "https://acme.example/v1", apiKey: "sk-acme-0123456789" } } },
        }),
      );
      await withEnv({ HOME: undefined, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), PI_CODING_AGENT_DIR: join(root, "pi") }, async () => {
        process.chdir(work);
        await prepareOpencodeHome({ home });
        const { occurrences } = collectSettingsSecrets({ home });
        hideSettingsSecrets({ home }, occurrences, () => "placeholder");
      });
      const copy = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"));
      assert.equal(copy.provider.acme.options.apiKey, "placeholder");
      assert.equal(copy.username, `{file:~/${name}}`);
    } finally {
      process.chdir(before);
    }
  });

  it("leaves short keys, common words and the provider's own name as they are", async () => {
    const keys = { loop: "x", openai: "node", local: "opencode", seven: "sk-1234", "my-provider": "my-provider" };
    const { hide, copy } = await privateHome({
      [`${PI}/models.json`]: {
        providers: Object.fromEntries(Object.entries({ ...keys, eight: "12345678" }).map(([name, apiKey]) => [name, { baseUrl: `https://${name}.example/v1`, apiKey }])),
      },
    });
    assert.deepEqual(hostsByKey(hide()), { "12345678": ["eight.example"] });
    const { providers } = JSON.parse(copy("pi-agent/models.json"));
    for (const [name, key] of Object.entries(keys)) assert.equal(providers[name].apiKey, key);
    assert.match(providers.eight.apiKey, /^placeholder-/, "a key of 8 characters is replaced");
  });

  it("gives two providers with the same key a placeholder each", async () => {
    const shared = "same-key-0123456789";
    const { hide, copy } = await privateHome({
      [`${PI}/models.json`]: {
        providers: { eu: { baseUrl: "https://eu.example/v1", apiKey: shared }, us: { baseUrl: "https://us.example/v1", apiKey: shared } },
      },
    });
    const placeholders = new Map(hide().occurrences.map((occurrence, i) => [occurrence.hosts[0]!.host, `placeholder-${i}`]));
    const { providers } = JSON.parse(copy("pi-agent/models.json"));
    assert.equal(providers.eu.apiKey, placeholders.get("eu.example"));
    assert.equal(providers.us.apiKey, placeholders.get("us.example"));
    assert.notEqual(providers.eu.apiKey, providers.us.apiKey);
  });

  it("hides every field whose name ends in a credential word, wherever it is, and drops comments", async () => {
    const names = [
      "secretAccessKey", "accessKeyId", "sessionToken", "bearerToken", "clientSecret", "password", "Authorization", "Cookie",
      "X-Auth", "X-Credential", "x-litellm-key", "CF-Access-Client-Secret",
    ];
    const fields = Object.fromEntries(names.map((name) => [name, `hidden-${name}-0123456789`]));
    const kept = {
      permission: { read: { "*secret*": "deny", secret: "kept-permission-0123456789" } },
      keybinds: { apiKey: "kept-keybind-0123456789" },
      agent: { build: { permissions: { token: "kept-agent-permission-0123456789" } } },
      models: { m: { tokenizer: "kept-sentencepiece-tokenizer" } },
    };
    const settings = { ...kept, plugin: [["opencode-x", fields]], server: fields };
    const { hide, copy } = await privateHome({
      [`${OPENCODE}/opencode.json`]: `{ // "apiKey": "hidden-in-a-comment-0123456789"\n${JSON.stringify(settings).slice(1)}`,
      [`${PI}/settings.json`]: { webfetch: fields },
    });
    hide();
    const text = copy(`${OPENCODE}/opencode.json`);
    assert.doesNotMatch(text + copy("pi-agent/settings.json"), /hidden-/);
    const { plugin, server, ...rest } = JSON.parse(text);
    assert.deepEqual(rest, kept, "permissions, keybinds and names that only contain such a word are untouched");
    assert.deepEqual(Object.keys(plugin[0][1]), names);
    assert.deepEqual(Object.keys(server), names);
  });

  it("resolves opencode's {file:...}, hides a key that comes from a file, and keeps {env:...}", async () => {
    const key = "file-key-0123456789";
    const { home, hostHome, hide, copy } = await privateHome({
      [`${OPENCODE}/my.key`]: `  ${key}  \n`,
      [`${OPENCODE}/prompts/build.md`]: "You are the build agent.\n",
      "shared.md": "Shared prompt\n",
      [`${OPENCODE}/opencode.json`]: {
        agent: { build: { prompt: "{file:./prompts/build.md}" }, review: { prompt: "{file:~/shared.md}" } },
        providers: {
          file: { settings: { baseURL: "https://file.example/v1", apiKey: "{file:./my.key}", headers: { "x-auth": "Bearer {file:./my.key}" } } },
          env: { settings: { baseURL: "https://env.example/v1", apiKey: "{env:MY_SECRET}" } },
        },
      },
    });
    assert.deepEqual(hostsByKey(hide()), { [key]: ["file.example"], [`Bearer ${key}`]: ["file.example"] });
    const text = copy(`${OPENCODE}/opencode.json`);
    const { agent, providers } = JSON.parse(text);
    assert.equal(agent.build.prompt, "You are the build agent.");
    assert.equal(agent.review.prompt, "Shared prompt");
    assert.equal(providers.env.settings.apiKey, "{env:MY_SECRET}");
    assert.match(providers.file.settings.apiKey, /^placeholder-/);
    assert.equal(text.includes(key), false);
    assert.equal(existsSync(join(home, OPENCODE, "my.key")), false, "the key file is not copied");
    assert.equal(readFileSync(join(hostHome, OPENCODE, "my.key"), "utf8"), `  ${key}  \n`);
  });

  it("hides keys in a settings file whose name differs in letter case", { skip: SKIP_CASE_SENSITIVE }, async () => {
    const { hostHome, hide, copy } = await privateHome({
      [`${OPENCODE}/OpenCode.json`]: { providers: { openai: { settings: { apiKey: "case-key-0123456789" } } } },
    });
    assert.deepEqual(hostsByKey(hide()), { "case-key-0123456789": ["api.openai.com"] });
    assert.doesNotMatch(copy(`${OPENCODE}/opencode.json`), /case-key/);
    assert.match(readFileSync(join(hostHome, OPENCODE, "OpenCode.json"), "utf8"), /case-key/, "the person's file is unchanged");
  });

  it("replaces a read-only copy, and never writes through a link the run left", async () => {
    const { home, hostHome, hide, copy } = await privateHome({
      [`${OPENCODE}/opencode.json`]: { provider: { openai: { options: { apiKey: "linked-key-0123456789" } } } },
    });
    const hostFile = join(hostHome, OPENCODE, "opencode.json");
    const original = readFileSync(hostFile, "utf8");
    const file = join(home, OPENCODE, "opencode.json");
    chmodSync(file, 0o444);
    hide();
    assert.doesNotMatch(copy(`${OPENCODE}/opencode.json`), /linked-key/);

    rmSync(file);
    symlinkSync(hostFile, file);
    symlinkSync(hostFile, join(home, "pi-agent", "models.json"));
    hide();
    assert.equal(readFileSync(hostFile, "utf8"), original, "the person's file is unchanged");
    assert.equal(readlinkSync(file), hostFile);
    assert.equal(readlinkSync(join(home, "pi-agent", "models.json")), hostFile, "a link that is no copy of a setting is left alone");
  });
});
