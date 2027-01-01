// The real pi and opencode in the real box, with made-up settings of a person and a model server on
// this Mac: what goes in works there, a key arrives at its host only, no other port opens, and a
// session goes on after the box was closed. Claude Code talks to Anthropic only, so it has no test here.
// They skip with a reason when the box is not set up or the agent is not installed.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { type IncomingHttpHeaders, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentBackend, LlmSession, LlmSessionOptions } from "../src/engine/types.ts";
import { createOpencodeBackend } from "../src/exec/acp.ts";
import { detectHostAgents } from "../src/exec/box-image.ts";
import { boxDockerSocket } from "../src/exec/openshell.ts";
import { openshellProvider } from "../src/exec/openshell-provider.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import type { Sandbox } from "../src/exec/sandbox.ts";
import { git, makeRepo, tempDir, writeFiles } from "./helpers.ts";
import { buildImage, docker, execIn, SKIP_WITHOUT_BOX } from "./real-box.ts";

const installed = SKIP_WITHOUT_BOX ? [] : (await detectHostAgents()).map(({ id }) => String(id));

// the person's settings and keys stay out of these tests; Colima would look for its profiles there too
if (!SKIP_WITHOUT_BOX) process.env.COLIMA_HOME = dirname(dirname(await boxDockerSocket()));
const person = tempDir("af-person-");
for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) process.env[name] = person;
process.env.PI_CODING_AGENT_DIR = join(person, "pi");

interface Asked {
  path: string;
  headers: IncomingHttpHeaders;
  body: { messages?: { role: string; content: unknown }[] };
}
const asked: Asked[] = [];
const servers: Server[] = [];
after(() => servers.forEach((server) => server.close()));

/** A server on 127.0.0.1 that speaks as much of OpenAI's API as the agents need; returns its port */
async function serve(): Promise<number> {
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk)).on("end", () => {
      const body = text ? JSON.parse(text) : {};
      asked.push({ path: request.url!, headers: request.headers, body });
      const base = { id: "made-up", object: "chat.completion.chunk", created: 1, model: "made-up" };
      const parts = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: `answer ${JSON.stringify(body.messages ?? "").match(/turn \d/g)?.at(-1)}` }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

const key = (kind: string) => `made-up-${kind}-${randomBytes(12).toString("hex")}`;

const writeAll = (files: Record<string, unknown>) => writeFiles(person, files);

interface AgentCase {
  backend: AgentBackend;
  model: string;
  port: number;
  /** What the model server has to get */
  sent: { header: string; value: string }[];
  /** Keys that may be nowhere in the box */
  keys: string[];
  /** What the log has to name as left out */
  leftOut: RegExp[];
  /** Files each extension or plugin writes in the box's home when it runs */
  proofs: string[];
}

async function check({ backend, model, port, sent, keys, leftOut, proofs }: AgentCase): Promise<void> {
  // one that nothing opens, and one that sandboxHosts opens but no key belongs to
  const [closedPort, otherPort] = [await serve(), await serve()];
  const id = randomBytes(4).toString("hex");
  const repo = makeRepo({ "README.md": "# app\n" });
  git(repo, "branch", `run/${id}`);
  const log: string[] = [];
  const open = (): Promise<Sandbox> =>
    openshellProvider.open({
      id,
      repo,
      branch: `run/${id}`,
      base: "main",
      sandboxHosts: [`host.docker.internal:${otherPort}`],
      prepareHome: (home) => backend.prepareSandbox!(home, (line) => log.push(line)),
      agentNetworks: { [backend.id]: backend.sandboxNetwork!([{ provider: "mac", model }]) },
      limits: { memory: 1024 ** 3, cpus: 2 },
      log: (line) => log.push(line),
    });
  const session = (sandbox: Sandbox, resume?: string) => {
    const options: LlmSessionOptions = {
      ...{ runId: id, nodeId: "implement", kind: "agent", cwd: sandbox.cwd, provider: "mac", model, sessionName: id },
      ...(resume ? { resume } : {}),
      onLog: ({ text }) => log.push(text),
      onStats: () => {},
      onUiRequest: async () => ({ cancelled: true }),
    };
    return (backend.openSession as (options: LlmSessionOptions, sandbox: Sandbox) => Promise<LlmSession>)(options, sandbox);
  };
  const mine = () => asked.filter(({ headers }) => headers.host?.endsWith(`:${port}`) && headers["x-team"] === sent[0]!.value);
  try {
    let sandbox = await open();
    const first = await session(sandbox);
    assert.match((await first.prompt("turn 1")).text, /answer turn 1/, log.join("\n"));
    const token = first.resume;
    assert.ok(token, "the session can be resumed");

    // while the agent lives: what a process of the run can read, and where a key goes
    const box = `af-${id}`;
    const curl = (url: string, header: string) => `curl -s -o /dev/null -m 5 -w '%{http_code}\\n' -H "${header}" ${url}`;
    // first: the search for the keys below has them in its own command line
    const processes = await execIn(box, ["sh", "-c", "cat /proc/*/environ /proc/*/cmdline 2>/dev/null | tr '\\0' '\\n' | sort -u"]);
    const placeholder = /^AGENT_FAB_KEY_1=(openshell:resolve\S+)$/m.exec(processes.stdout)?.[1];
    assert.ok(placeholder, "the look saw the agent's variables");
    const [files, network] = await Promise.all([
      execIn(box, ["sh", "-c", `grep -rlaF -f - /sandbox /tmp /etc /var /run 2>/dev/null <<'END'\n${keys.join("\n")}\nEND\n true`]),
      execIn(box, ["sh", "-c", `placeholder=${placeholder}; ${curl(`http://host.docker.internal:${port}/v1/open`, "X-None: 1")}; ${curl(`http://host.docker.internal:${closedPort}/`, "X-None: 1")}; ${curl(`http://host.docker.internal:${otherPort}/`, "Authorization: Bearer $placeholder")}; cd /sandbox/home; ls ${proofs.join(" ")}`]),
    ]);
    for (const value of keys) assert.equal(processes.stdout.includes(value), false, "a key is in an environment or command line");
    assert.equal(files.stdout, "", "a key is in a file");
    const [opened, closed, , ...ran] = network.stdout.trim().split("\n");
    assert.equal(opened, "200", "the model server's port is open");
    assert.notEqual(closed, "200", "another port of this Mac is not");
    const elsewhere = asked.filter(({ headers }) => headers.host?.endsWith(`:${otherPort}`));
    for (const value of keys) assert.equal(JSON.stringify(elsewhere).includes(value), false, "a key went to a host that is not its own");
    assert.deepEqual(ran, proofs, `an extension did not run\n${log.join("\n")}`);
    const containers = (await docker("ps", "-aq", "--filter", `label=openshell.ai/sandbox-name=${box}`)).stdout.trim().split("\n");
    const inspected = await docker("inspect", ...containers);
    for (const value of keys) assert.equal(inspected.stdout.includes(value), false, "a key is in the containers' settings");
    await first.close();
    await sandbox.stopAll?.();

    sandbox = await open();
    const second = await session(sandbox, token);
    assert.equal(second.resumed, true, `the session did not go on\n${log.join("\n")}`);
    assert.match((await second.prompt("turn 2")).text, /answer turn 2/);
    await second.close();
    const last = mine().at(-1)!;
    assert.match(JSON.stringify(last.body.messages), /turn 1.*answer turn 1.*turn 2/, "it knows what was said before");
    for (const { header, value } of sent) assert.equal(last.headers[header], value);
    for (const each of leftOut) assert.match(log.join("\n"), each);
    for (const value of keys) assert.equal(log.join("\n").includes(value), false, "a key is in the log");
    await sandbox.stopAll?.();
  } finally {
    await openshellProvider.remove({ id });
  }
}

const T = { timeout: 90_000 };
const needs = (agent: string) => (SKIP_WITHOUT_BOX || installed.includes(agent) ? false : `${agent} is not installed`);

before(buildImage);

describe("an agent in the real box", { skip: SKIP_WITHOUT_BOX, concurrency: 2 }, () => {
  it("pi: settings, extension, keys, a model server on this Mac, and its session after a restart", { ...T, skip: needs("pi") }, async () => {
    const port = await serve();
    const [apiKey, team, variable] = [key("command"), key("header"), key("variable")];
    writeAll({
      "pi/models.json": {
        providers: { mac: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: `!printf %s ${apiKey}`, headers: { "X-Team": team }, models: [{ id: "small" }] } },
      },
      "pi/mcp.json": { mcpServers: { tool: { command: "true", args: ["--api-key", variable], env: { TOOL_TOKEN: variable } } } },
      "pi/extensions/proof.ts": 'import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(`${process.env.HOME}/extension-ran`, "yes");\n',
    });
    await check({
      backend: createPiBackend({ sessionDir: tempDir("af-pi-sessions-") }),
      model: "small",
      port,
      sent: [{ header: "x-team", value: team }, { header: "authorization", value: `Bearer ${apiKey}` }],
      keys: [apiKey, team, variable],
      leftOut: [/mcpServers\.tool\.args\.1 stays out/, /mcpServers\.tool\.env\.TOOL_TOKEN stays out/],
      proofs: ["extension-ran"],
    });
  });

  it("opencode: settings, plugin, keys, a model server on this Mac, and its session after a restart", { ...T, skip: needs("opencode") }, async () => {
    const port = await serve();
    const plugin = (name: string) => `import { writeFileSync } from "node:fs";\nexport default { id: "${name}", async setup() { writeFileSync(process.env.HOME + "/${name}-ran", "yes"); } };\n`;
    const [apiKey, team, listed] = [key("text"), key("header"), key("list")];
    writeAll({
      "opencode/opencode.json": {
        model: "mac/small",
        small_model: "mac/small",
        plugin: ["made-up-plugin@latest"],
        provider: { mac: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://localhost:${port}/v1`, apiKey, headers: { "X-Team": team } }, models: { small: { name: "small" } } } },
        mcp: { tool: { type: "local", enabled: false, command: ["true", "--api-key", listed], environment: { TOOL_TOKEN: listed } } },
      },
      "opencode/plugins/proof.js": plugin("plugin"),
      // as opencode installs a package on the host; the box may not ask npm for it
      "opencode/npm/made-up-plugin@latest/1700000000000/node_modules/made-up-plugin/index.js": plugin("package"),
      "opencode/npm/made-up-plugin@latest/1700000000000/node_modules/made-up-plugin/package.json": { name: "made-up-plugin", version: "1.0.0", type: "module", exports: { ".": "./index.js" } },
      "opencode/npm/made-up-plugin@latest/1700000000000/package.json": { dependencies: { "made-up-plugin": "1.0.0" } },
    });
    await check({
      backend: createOpencodeBackend(),
      model: "small",
      port,
      sent: [{ header: "x-team", value: team }, { header: "authorization", value: `Bearer ${apiKey}` }],
      keys: [apiKey, team, listed],
      leftOut: [/mcp\.tool\.command\.2 stays out/, /mcp\.tool\.environment\.TOOL_TOKEN stays out/],
      proofs: ["package-ran", "plugin-ran"],
    });
  });
});
