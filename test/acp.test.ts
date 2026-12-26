import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { type LlmSessionOptions, type LogEntry, ModelError, type RunStats, type UiRequest, type UiResponse } from "../src/engine/types.ts";
import { AcpSession, acpModelValue, checkAcpModel, createClaudeBackend, createOpencodeBackend } from "../src/exec/acp.ts";

// A fake ACP agent (protocol version 1) in the manner of `opencode acp`. It logs every message it
// receives to FAKE_LOG and keeps its sessions in FAKE_STATE, so a second process can resume them.
// What a prompt does depends on its text: hello, ask, wait, slow, fail, exit, exit-child; otherwise an echo.
const FAKE_AGENT = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const env = process.env;
const log = (o) => appendFileSync(env.FAKE_LOG, JSON.stringify(o) + "\\n");
const sessions = () => (existsSync(env.FAKE_STATE) ? JSON.parse(readFileSync(env.FAKE_STATE, "utf8")) : []);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const chunk = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const claude = env.FAKE_CLAUDE === "1";
const modelValues = claude ? ["default", "opus", "fable", "sonnet", "haiku"] : ["prov/a", "prov/b", "other/c"];
const effortValues = claude ? ["default", "low", "medium", "high", "xhigh", "max"] : ["default", "high"];
const modeValues = claude
  ? ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].filter(
      (v) => !(env.FAKE_NO_AUTO === "1" && v === "auto") && !(env.FAKE_NO_ACCEPT === "1" && v === "acceptEdits"),
    )
  : [];
const config = (model = currentModel, effort = currentEffort, mode = currentMode) => [
  ...(env.FAKE_NO_MODEL === "1"
    ? []
    : [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: modelValues.map((value) => ({ value, name: value })) }]),
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort, options: effortValues.map((value) => ({ value, name: value })) },
  ...(claude ? [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: modeValues.map((value) => ({ value, name: value })) }] : []),
];
let currentModel = env.FAKE_MODEL ?? modelValues[0];
let currentEffort = "default";
let currentMode = env.FAKE_MODE ?? (modeValues.includes("auto") ? "auto" : "default");
log({ start: true, marker: [env.AGENT_FAB, env.PI_FAB ?? null], extra: env.EXTRA });
let nextRequest = 1000;
const waiting = new Map(); // our requests to the client
let cancel = () => {};
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === undefined) return waiting.get(msg.id)?.(msg.result);
  const ok = (result) => send({ id: msg.id, result });
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      return ok({ protocolVersion: Number(env.FAKE_PROTOCOL ?? 1), agentCapabilities: { loadSession: true, sessionCapabilities: { resume: env.FAKE_RESUME === "0" ? null : {}, delete: {} } } });
    case "session/new": {
      const sessionId = "ses_" + Math.random().toString(36).slice(2, 8);
      writeFileSync(env.FAKE_STATE, JSON.stringify([...sessions(), sessionId]));
      return ok({ sessionId, configOptions: config() });
    }
    case "session/resume":
    case "session/load":
      if (!sessions().includes(p.sessionId)) return send({ id: msg.id, error: { code: -32002, message: "Session not found" } });
      if (msg.method === "session/load") chunk(p.sessionId, "replayed history");
      return ok({ configOptions: config() });
    case "session/set_config_option":
      if (p.configId === "model") currentModel = p.value;
      if (p.configId === "effort") currentEffort = p.value;
      if (p.configId === "mode") currentMode = p.value;
      return ok({ configOptions: config() });
    case "session/delete":
      return ok({});
    case "session/cancel":
      return cancel();
    case "session/prompt": {
      const s = p.sessionId;
      const text = p.prompt[0].text;
      if (text === "hello") {
        update(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        chunk(s, "Hi ");
        update(s, { sessionUpdate: "tool_call", toolCallId: "t1", title: "bash ls", status: "pending" });
        update(s, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed", title: "bash ls" });
        chunk(s, "there");
        update(s, { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.5, currency: "USD" } });
        return ok({ stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } });
      }
      if (text === "ask") {
        const id = nextRequest++;
        const answer = new Promise((resolve) => waiting.set(id, resolve));
        send({ id, method: "session/request_permission", params: { sessionId: s, toolCall: { toolCallId: "t2", title: "edit a.txt" }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
        const result = await answer;
        chunk(s, "chose " + (result.outcome.optionId ?? result.outcome.outcome));
        return ok({ stopReason: "end_turn" });
      }
      if (text === "wait") return (cancel = () => ok({ stopReason: "cancelled" }));
      if (text === "Reply with exactly: ok" && env.FAKE_CHECK === "retry") {
        update(s, { sessionUpdate: "session_info_update", _meta: { "opencode/retry": { attempt: 2, error: { type: "provider.transport", message: "ETIMEDOUT: Unable to connect" } } } });
        return;
      }
      if (text === "slow") return setTimeout(() => (chunk(s, "slow done"), ok({ stopReason: "end_turn" })), 150);
      if (text === "switch-model") {
        currentModel = env.FAKE_SWITCH_MODEL ?? "other/c";
        update(s, { sessionUpdate: "config_option_update", configOptions: config() });
        chunk(s, "switched model");
        return ok({ stopReason: "end_turn" });
      }
      if (text === "fail") return send({ id: msg.id, error: { code: -32000, message: "403 Forbidden", data: { errorName: "APIError" } } });
      if (text === "exit") process.exit(3);
      if (text === "exit-child") {
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: ["ignore", "inherit", "inherit"] });
        process.exit(5);
      }
      if (text === "Reply with exactly: ok" && env.FAKE_CHECK === "fail") return send({ id: msg.id, error: { code: -32000, message: "401 Unauthorized" } });
      chunk(s, "echo: " + text);
      return ok({ stopReason: "end_turn" });
    }
    default:
      return send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`;

const T = { skip: process.platform === "win32" };
let dir: string;
let fakeAgent: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-fab-acp-"));
  fakeAgent = join(dir, "fake-acp.mjs");
  writeFileSync(fakeAgent, FAKE_AGENT);
  chmodSync(fakeAgent, 0o755);
});

interface Harness {
  options: LlmSessionOptions;
  logs: LogEntry[];
  stats: RunStats[];
  asked: UiRequest[];
  /** Everything the agent received */
  received: () => { method?: string; params?: Record<string, unknown>; marker?: (string | null)[]; extra?: string }[];
}

let counter = 0;
function harness(extra: Partial<LlmSessionOptions> = {}, env: Record<string, string> = {}, answer: (r: UiRequest) => UiResponse = () => ({ cancelled: true })): Harness {
  const n = ++counter;
  const logFile = join(dir, `log-${n}.jsonl`);
  const logs: LogEntry[] = [];
  const stats: RunStats[] = [];
  const asked: UiRequest[] = [];
  const options: LlmSessionOptions = {
    runId: "r1",
    nodeId: "n1",
    kind: "agent",
    cwd: dir,
    env: { FAKE_LOG: logFile, FAKE_STATE: join(dir, "sessions.json"), ...env },
    sessionName: "test",
    onLog: (e) => logs.push({ t: 0, nodeId: "n1", ...e }),
    onStats: (s) => stats.push(s),
    onUiRequest: async (r) => (asked.push(r), answer(r)),
    ...extra,
  };
  const received = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { options, logs, stats, asked, received };
}

const agent = () => ({ id: "fake", command: fakeAgent, args: [] });
const methods = (h: Harness) => h.received().map((m) => m.method).filter(Boolean);
const sets = (h: Harness) => h.received().filter((m) => m.method === "session/set_config_option").map((m) => `${m.params!.configId}=${m.params!.value}`);
const claudeHarness = (extra: Partial<LlmSessionOptions> = {}, env: Record<string, string> = {}, answer: (r: UiRequest) => UiResponse = () => ({ cancelled: true })): Harness =>
  harness(extra, { FAKE_CLAUDE: "1", ...env }, answer);

async function withProcessEnv(over: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(over)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("AcpSession", () => {
  it("streams text, thinking and tools into the log, reports cost and tokens, and returns the turn's text", T, async () => {
    const h = harness({}, { EXTRA: "yes" });
    const session = await AcpSession.open(agent(), h.options);
    const result = await session.prompt("hello");
    await session.close();
    assert.deepEqual(result, { text: "Hi there", aborted: false });
    assert.ok(session.resume?.startsWith("ses_"), "the session id is the resume token");
    assert.deepEqual(h.logs.filter((e) => e.kind === "text").map((e) => e.text).join(""), "Hi there");
    assert.ok(h.logs.some((e) => e.kind === "thinking" && e.text === "thinking"));
    assert.ok(h.logs.some((e) => e.kind === "tool" && e.text === "bash ls"));
    assert.ok(h.logs.some((e) => e.kind === "tool_end" && e.text === "✗ bash ls"));
    assert.deepEqual(h.stats.at(-1), { tokens: 100, cost: 0.5 });
    const start = h.received()[0]!;
    assert.deepEqual(start.marker, ["1", null], "AGENT_FAB=1 marks the agent's process; PI_FAB is not set");
    assert.equal(start.extra, "yes", "the run's environment reaches the agent");
    const init = h.received().find((m) => m.method === "initialize")!;
    assert.equal(init.params!.protocolVersion, 1);
    const created = h.received().find((m) => m.method === "session/new")!;
    assert.deepEqual(created.params, { cwd: dir, mcpServers: [] });
  });

  it("sets model and effort, finds a model given without provider, and rejects one the agent does not offer", T, async () => {
    const h = harness({ provider: "prov", model: "b", thinking: "high" });
    await (await AcpSession.open(agent(), h.options)).close();
    const sets = h.received().filter((m) => m.method === "session/set_config_option").map((m) => `${m.params!.configId}=${m.params!.value}`);
    assert.deepEqual(sets, ["model=prov/b", "effort=high"]);

    const bare = harness({ model: "c" });
    await (await AcpSession.open(agent(), bare.options)).close();
    assert.deepEqual(bare.received().filter((m) => m.method === "session/set_config_option").map((m) => m.params!.value), ["other/c"]);

    const unknown = harness({ provider: "prov", model: "zzz" });
    await assert.rejects(AcpSession.open(agent(), unknown.options), (err: Error) => err instanceof ModelError && /does not know the model prov\/zzz/.test(err.message));

    const effort = harness({ thinking: "max" });
    await (await AcpSession.open(agent(), effort.options)).close();
    assert.ok(effort.logs.some((e) => /reasoning effort max not offered/.test(e.text)));
  });

  it("reports the model as currentValue of the model option: default, named, changed and resumed", T, async () => {
    const plain = harness();
    const session = await AcpSession.open(agent(), plain.options);
    assert.equal(session.model, "prov/a", "the agent's default model");
    assert.deepEqual(plain.received().filter((m) => m.method === "session/set_config_option"), []);
    const token = session.resume!;
    await session.close();

    const named = harness({ provider: "prov", model: "b" });
    const chosen = await AcpSession.open(agent(), named.options);
    assert.equal(chosen.model, "prov/b", "the model the agent really switched to");
    await chosen.close();

    const changing = harness();
    const live = await AcpSession.open(agent(), changing.options);
    await live.prompt("switch-model");
    assert.equal(live.model, "other/c", "a config_option_update reports the new model");
    await live.close();

    const resumed = harness({ resume: token }, { FAKE_MODEL: "prov/b" });
    const again = await AcpSession.open(agent(), resumed.options);
    assert.equal(again.resumed, true);
    assert.equal(again.model, "prov/b", "a resumed session reports its model too");
    await again.close();

    const silent = harness({}, { FAKE_NO_MODEL: "1" });
    const none = await AcpSession.open(agent(), silent.options);
    assert.equal(none.model, undefined, "an agent without a model option tells nothing");
    await none.close();
  });

  it("turns a permission request into a question and answers with the chosen option", T, async () => {
    const h = harness({}, {}, (r) => ({ value: r.options![0] }));
    const session = await AcpSession.open(agent(), h.options);
    assert.equal((await session.prompt("ask")).text, "chose once");
    assert.deepEqual(h.asked.map((r) => [r.method, r.title, r.options]), [["select", "Allow: edit a.txt", ["Allow once", "Reject"]]]);
    await session.close();

    const declined = harness();
    const s2 = await AcpSession.open(agent(), declined.options);
    assert.equal((await s2.prompt("ask")).text, "chose cancelled");
    await s2.close();
  });

  it("abort cancels the turn and reports it aborted", T, async () => {
    const h = harness();
    const session = await AcpSession.open(agent(), h.options);
    const pending = session.prompt("wait");
    await new Promise((r) => setTimeout(r, 100));
    await session.abort();
    assert.deepEqual(await pending, { text: "", aborted: true });
    assert.ok(methods(h).includes("session/cancel"));
    await session.close();
  });

  it("steer cancels the turn and sends its text as the next prompt; followUp waits for the turn", T, async () => {
    const h = harness();
    const session = await AcpSession.open(agent(), h.options);
    const steered = session.prompt("wait");
    await new Promise((r) => setTimeout(r, 100));
    await session.steer("change course");
    assert.deepEqual(await steered, { text: "echo: change course", aborted: false });

    const followed = session.prompt("slow");
    await session.followUp("and then");
    assert.deepEqual(await followed, { text: "echo: and then", aborted: false });
    const prompts = h.received().filter((m) => m.method === "session/prompt").map((m) => (m.params!.prompt as { text: string }[])[0]!.text);
    assert.deepEqual(prompts, ["wait", "change course", "slow", "and then"]);
    await session.close();
  });

  it("resumes a saved session after a restart, and starts a new one for an unknown token", T, async () => {
    const first = await AcpSession.open(agent(), harness().options);
    const token = first.resume!;
    await first.close();

    const h = harness({ resume: token, used: { tokens: 250, cost: 0.2 } });
    const again = await AcpSession.open(agent(), h.options);
    assert.equal(again.resumed, true);
    assert.equal(again.resume, token);
    assert.ok(methods(h).includes("session/resume") && !methods(h).includes("session/new"));
    await again.prompt("hello");
    assert.deepEqual(h.stats.at(-1), { tokens: 350, cost: 0.5 }, "tokens add up, the cost is the session's own total");
    await again.close();

    const lost = harness({ resume: "/some/pi/session.jsonl", used: { tokens: 250, cost: 0.2 } });
    const fresh = await AcpSession.open(agent(), lost.options);
    assert.equal(fresh.resumed, false);
    assert.notEqual(fresh.resume, "/some/pi/session.jsonl");
    await fresh.prompt("hello");
    assert.equal(lost.stats.at(-1)?.tokens, 100, "a new session starts at 0");
    await fresh.close();
  });

  it("loads a session when the agent cannot resume, without logging the replayed history", T, async () => {
    const first = await AcpSession.open(agent(), harness().options);
    const token = first.resume!;
    await first.close();
    const h = harness({ resume: token }, { FAKE_RESUME: "0" });
    const loaded = await AcpSession.open(agent(), h.options);
    assert.equal(loaded.resumed, true);
    assert.ok(methods(h).includes("session/load"));
    assert.ok(!h.logs.some((e) => e.text.includes("replayed")), "replay not logged");
    await loaded.close();
  });

  it("a failed model call is a ModelError; an agent that exits is not", T, async () => {
    const h = harness();
    const session = await AcpSession.open(agent(), h.options);
    await assert.rejects(session.prompt("fail"), (err: Error) => err instanceof ModelError && err.message === "Model call failed: 403 Forbidden (APIError)");
    await assert.rejects(session.prompt("exit"), (err: Error) => !(err instanceof ModelError) && /fake exited during the stage/.test(err.message));
    await session.close();
  });

  it("rejects promptly when the agent exits while a child still keeps its stdout and stderr open", T, async () => {
    const h = harness();
    const session = await AcpSession.open(agent(), h.options);
    const started = Date.now();
    await assert.rejects(session.prompt("exit-child"), /fake exited during the stage/);
    assert.ok(Date.now() - started < 2000, `prompt rejected after ${Date.now() - started} ms`);
    await session.close();
  });

  it("refuses an agent with another protocol version, and one that cannot start", T, async () => {
    await assert.rejects(AcpSession.open(agent(), harness({}, { FAKE_PROTOCOL: "2" }).options), /speaks ACP version 2, agent-fab needs 1/);
    await assert.rejects(AcpSession.open({ id: "gone", command: join(dir, "missing"), args: [] }, harness().options), /gone could not be started/);
  });
});

describe("checkAcpModel", () => {
  it("passes when the model answers and removes its session", T, async () => {
    const h = harness();
    await checkAcpModel(agent(), { provider: "prov", model: "a" }, dir, 10_000, h.options.env);
    assert.ok(methods(h).includes("session/delete"));
  });

  it("rejects with a ModelError for an unknown model or a failing call", T, async () => {
    await assert.rejects(checkAcpModel(agent(), { provider: "prov", model: "zzz" }, dir, 10_000, harness().options.env), (err: Error) => err instanceof ModelError && /does not know the model/.test(err.message));
    await assert.rejects(checkAcpModel(agent(), {}, dir, 10_000, harness({}, { FAKE_CHECK: "fail" }).options.env), (err: Error) => err instanceof ModelError && /401 Unauthorized/.test(err.message));
  });
});

describe("checkAcpModel when the agent keeps retrying", () => {
  it("names the error it retries after", T, async () => {
    await assert.rejects(
      checkAcpModel(agent(), {}, dir, 500, harness({}, { FAKE_CHECK: "retry" }).options.env),
      (err: Error) => err instanceof ModelError && err.message === "no answer within 1s (fake keeps retrying: ETIMEDOUT: Unable to connect)",
    );
  });
});

describe("acpModelValue", () => {
  it("names the model as provider/model, or finds the one offered value with that model", () => {
    assert.equal(acpModelValue({ provider: "p", model: "m" }, []), "p/m");
    assert.equal(acpModelValue({ model: "m" }, ["x/m", "y/n"]), "x/m");
    assert.equal(acpModelValue({ model: "m" }, ["x/m", "y/m"]), "m", "ambiguous: as written");
    assert.equal(acpModelValue({}, ["x/m"]), undefined);
    assert.equal(acpModelValue({ provider: "anthropic", model: "opus" }, ["default", "opus"]), "opus", "an agent naming models without a provider accepts the model with provider anthropic");
    assert.equal(acpModelValue({ provider: "p", model: "m" }, ["p/m", "m"]), "p/m", "a provider-prefixed value wins");
    assert.equal(acpModelValue({ provider: "p", model: "m" }, ["other/m"]), "p/m", "never takes a model of another provider");
  });
});

describe("opencode backend", () => {
  it("runs opencode acp, or the command in AGENT_FAB_OPENCODE", () => {
    assert.equal(createOpencodeBackend().id, "opencode");
  });
});

describe("claude backend", () => {
  it("runs claude-agent-acp, or the command in AGENT_FAB_CLAUDE, and says how to install it when missing", T, async () => {
    assert.equal(createClaudeBackend().id, "claude");
    const binDir = mkdtempSync(join(dir, "claude-bin-"));
    const command = join(binDir, "claude-agent-acp");
    writeFileSync(command, readFileSync(fakeAgent), { mode: 0o755 });
    chmodSync(command, 0o755);
    const h = claudeHarness();
    await withProcessEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}`, AGENT_FAB_CLAUDE: undefined }, async () => {
      const session = await createClaudeBackend().openSession(h.options);
      await session.close();
    });
    assert.ok(methods(h).includes("initialize"), "the default command is claude-agent-acp");

    const named = claudeHarness();
    await withProcessEnv({ AGENT_FAB_CLAUDE: fakeAgent }, async () => {
      const session = await createClaudeBackend().openSession(named.options);
      await session.close();
    });
    assert.ok(methods(named).includes("initialize"), "AGENT_FAB_CLAUDE names another command");

    const missing = claudeHarness();
    await assert.rejects(
      createClaudeBackend(join(dir, "missing-claude-agent-acp")).openSession(missing.options),
      (err: Error) =>
        err.message.includes("claude could not be started") &&
        err.message.includes("npm install -g @agentclientprotocol/claude-agent-acp") &&
        err.message.includes("AGENT_FAB_CLAUDE"),
    );
  });

  it("takes model opus with provider anthropic and without one, and lists the offered models for an unknown one", T, async () => {
    for (const ref of [{ model: "opus" }, { provider: "anthropic", model: "opus" }]) {
      const h = claudeHarness(ref);
      const session = await createClaudeBackend(fakeAgent).openSession(h.options);
      assert.equal(session.model, "opus", `model opus for ${JSON.stringify(ref)}`);
      assert.ok(sets(h).includes("model=opus"));
      await session.close();
    }
    const unknown = claudeHarness({ model: "nope" });
    await assert.rejects(
      createClaudeBackend(fakeAgent).openSession(unknown.options),
      (err: Error) =>
        err instanceof ModelError &&
        err.message === "claude does not know the model nope (offered: default, opus, fable, sonnet, haiku)",
    );
    const unknownWithProvider = claudeHarness({ provider: "anthropic", model: "nope" });
    await assert.rejects(
      createClaudeBackend(fakeAgent).openSession(unknownWithProvider.options),
      (err: Error) =>
        err instanceof ModelError &&
        err.message === "claude does not know the model anthropic/nope (offered: default, opus, fable, sonnet, haiku)",
    );
  });

  it("sets the permission mode itself: auto, or acceptEdits where auto is not offered, never bypassPermissions, and the log names it", T, async () => {
    const auto = claudeHarness();
    await (await createClaudeBackend(fakeAgent).openSession(auto.options)).close();
    assert.ok(sets(auto).includes("mode=auto"));
    assert.ok(auto.logs.some((e) => e.kind === "info" && /permission mode auto/.test(e.text)));
    assert.ok(!sets(auto).some((s) => s.includes("bypassPermissions")));

    const noAuto = claudeHarness({}, { FAKE_NO_AUTO: "1", FAKE_MODE: "bypassPermissions" });
    await (await createClaudeBackend(fakeAgent).openSession(noAuto.options)).close();
    assert.ok(sets(noAuto).includes("mode=acceptEdits"));
    assert.ok(noAuto.logs.some((e) => e.kind === "info" && /permission mode acceptEdits/.test(e.text)));
    assert.ok(!sets(noAuto).some((s) => s.includes("bypassPermissions")));

    const neither = claudeHarness({}, { FAKE_NO_AUTO: "1", FAKE_NO_ACCEPT: "1" });
    await (await createClaudeBackend(fakeAgent).openSession(neither.options)).close();
    assert.ok(!sets(neither).some((s) => s.startsWith("mode=")), "never sets a mode it may not set");
  });

  it("turns what Claude still asks for into a question on the board", T, async () => {
    const h = claudeHarness({}, {}, (r) => ({ value: r.options![0] }));
    const session = await createClaudeBackend(fakeAgent).openSession(h.options);
    assert.equal((await session.prompt("ask")).text, "chose once");
    assert.deepEqual(h.asked.map((r) => [r.method, r.title, r.options]), [["select", "Allow: edit a.txt", ["Allow once", "Reject"]]]);
    await session.close();
  });

  it("continues threads after a restart, and steering and cancelling work", T, async () => {
    const backend = createClaudeBackend(fakeAgent);
    const first = await backend.openSession(claudeHarness().options);
    const token = first.resume!;
    assert.ok(token.startsWith("ses_"));
    await first.close();

    const h = claudeHarness({ resume: token, used: { tokens: 250, cost: 0.2 } });
    const again = await backend.openSession(h.options);
    assert.equal(again.resumed, true);
    assert.equal(again.resume, token);
    assert.ok(methods(h).includes("session/resume") && !methods(h).includes("session/new"));
    assert.deepEqual(await again.prompt("hello"), { text: "Hi there", aborted: false });
    assert.deepEqual(h.stats.at(-1), { tokens: 350, cost: 0.5 });
    await again.close();

    const steering = await backend.openSession(claudeHarness().options);
    const pending = steering.prompt("wait");
    await new Promise((r) => setTimeout(r, 100));
    await steering.steer("change course");
    assert.deepEqual(await pending, { text: "echo: change course", aborted: false });
    const slow = steering.prompt("slow");
    await steering.followUp("and then");
    assert.deepEqual(await slow, { text: "echo: and then", aborted: false });
    const waiting = steering.prompt("wait");
    await new Promise((r) => setTimeout(r, 100));
    await steering.abort();
    assert.deepEqual(await waiting, { text: "", aborted: true });
    await steering.close();
  });

  it("checks a Claude model through the backend, setting the permission mode and removing its session", T, async () => {
    const logFile = join(dir, "claude-model-check.jsonl");
    await withProcessEnv(
      { FAKE_CLAUDE: "1", FAKE_LOG: logFile, FAKE_STATE: join(dir, "claude-model-check-sessions.json"), FAKE_MODEL: undefined, FAKE_NO_AUTO: undefined, FAKE_NO_ACCEPT: undefined, FAKE_MODE: undefined },
      async () => {
        await createClaudeBackend(fakeAgent).checkModel!({ provider: "anthropic", model: "opus" }, dir);
      },
    );
    const received = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    const configured = received
      .filter((m) => m.method === "session/set_config_option")
      .map((m) => `${String(m.params!.configId)}=${String(m.params!.value)}`);
    assert.ok(configured.includes("model=opus"));
    assert.ok(configured.includes("mode=auto"));
    assert.ok(received.some((m) => m.method === "session/delete"));
  });
});
