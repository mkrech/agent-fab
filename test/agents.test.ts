// Agent backends: the agent attribute, validation against a board's backends, routing in the
// executors and the models per backend.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseDot } from "../src/dot/parse.ts";
import { type AgentBackend, type LlmSessionOptions, ModelError } from "../src/engine/types.ts";
import { RunManager } from "../src/board/manager.ts";
import { createBuiltinBackends } from "../src/exec/agents.ts";
import { createLocalExecutors, pickBackend } from "../src/exec/local.ts";
import { agentOf, buildWorkflow } from "../src/workflow/model.ts";
import { describeModel, modelKey, workflowModels } from "../src/workflow/models.ts";
import { type Diagnostic, validateAgents, validateWorkflow } from "../src/workflow/validate.ts";

const build = (source: string) => buildWorkflow(parseDot(source));
const messages = (ds: Diagnostic[], level: Diagnostic["level"]) => ds.filter((d) => d.level === level).map((d) => d.message);

/** Backend that records what reaches it */
function fakeBackend(id: string): AgentBackend & { opened: LlmSessionOptions[] } {
  const opened: LlmSessionOptions[] = [];
  return {
    id,
    opened,
    async openSession(options) {
      opened.push(options);
      return {
        resumed: false,
        prompt: async () => ({ text: id, aborted: false }),
        steer: async () => {},
        followUp: async () => {},
        abort: async () => {},
        close: async () => {},
      };
    },
  };
}

describe("agent attribute", () => {
  it("is read from the node, then the graph", () => {
    const wf = build(`digraph G { graph [agent=opencode] start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] b [prompt="b", agent=pi] start -> a -> b -> exit }`);
    assert.equal(agentOf(wf.nodes.get("a")!.attrs, wf.attrs), "opencode");
    assert.equal(agentOf(wf.nodes.get("b")!.attrs, wf.attrs), "pi");
    assert.equal(agentOf({}, {}), undefined);
  });

  it("warns on nodes that are no agent or prompt nodes", () => {
    const ds = validateWorkflow(build(`digraph G { start [shape=Mdiamond] exit [shape=Msquare] c [script="true", agent=opencode] start -> c -> exit }`));
    assert.deepEqual(messages(ds, "warning").filter((m) => /agent only applies/.test(m)), [`"c": agent only applies to agent and prompt nodes`]);
  });

});

describe("validateAgents", () => {
  const agents = [{ id: "pi", attrs: ["pi.extensions", "pi.skills", "pi.mcp"] }, { id: "opencode" }];

  it("accepts known agents and the default", () => {
    const wf = build(`digraph G { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] b [prompt="b", agent=opencode] start -> a -> b -> exit }`);
    assert.deepEqual(validateAgents(wf, agents), []);
  });

  it("refuses an agent the board does not have, naming the ones it has", () => {
    const wf = build(`digraph G { graph [agent=kiro] start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] start -> a -> exit }`);
    assert.deepEqual(messages(validateAgents(wf, agents), "error"), [`"a": unknown agent "kiro" (available: pi, opencode)`]);
  });

  it("refuses a thread whose nodes use different agents, the default counting as itself", () => {
    const thread = (b: string) =>
      build(`digraph G { start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a", fidelity=full, thread_id=t]
        b [prompt="b", fidelity=full, thread_id=t, ${b}]
        start -> a -> b -> exit }`);
    assert.deepEqual(messages(validateAgents(thread("agent=opencode"), agents), "error"), [`Thread "t": nodes use different agents (pi, opencode); a thread is one session of one agent`]);
    assert.deepEqual(validateAgents(thread("agent=pi"), agents), [], "no agent and agent=pi are the same");
  });

  it("warns about attributes of another backend", () => {
    const wf = build(`digraph G { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a", agent=opencode, pi.mcp=false] b [prompt="b", pi.mcp=false] start -> a -> b -> exit }`);
    assert.deepEqual(messages(validateAgents(wf, agents), "warning"), [`"a": pi.mcp only apply to agent=pi; the node runs with opencode`]);
  });
});

describe("local executors with several backends", () => {
  it("route by agent, the first backend is the default", async () => {
    const pi = fakeBackend("pi");
    const oc = fakeBackend("opencode");
    const executors = createLocalExecutors({ backends: [pi, oc] });
    assert.equal(executors.defaultAgent, "pi");
    const base = { runId: "r", nodeId: "n", kind: "agent" as const, cwd: "/tmp", sessionName: "s", onLog: () => {}, onStats: () => {}, onUiRequest: async () => ({}) };
    await executors.openSession(base);
    await executors.openSession({ ...base, agent: "opencode" });
    assert.equal(pi.opened.length, 1);
    assert.equal(oc.opened.length, 1);
  });

  it("refuse an unknown agent with a model error, so the run stops instead of retrying in a loop", () => {
    assert.throws(() => pickBackend([fakeBackend("pi")], "kiro"), (err: Error) => err instanceof ModelError && /Unknown agent "kiro" \(available: pi\)/.test(err.message));
    assert.throws(() => pickBackend([], undefined), ModelError);
  });

  it("tries to open the run's sandbox again after opening it failed", async () => {
    const pi = fakeBackend("pi");
    let opens = 0;
    const executors = createLocalExecutors({
      backends: [pi],
      sandbox() {
        opens++;
        if (opens === 1) return Promise.reject(new Error("sandbox could not be opened"));
        return {
          cwd: "/tmp",
          spawn() {
            throw new Error("not used by the fake backend");
          },
        };
      },
    });
    const base = { runId: "r", nodeId: "n", kind: "agent" as const, cwd: "/tmp", sessionName: "s", onLog: () => {}, onStats: () => {}, onUiRequest: async () => ({}) };
    await assert.rejects(executors.openSession(base), /sandbox could not be opened/);
    const session = await executors.openSession(base);
    await session.close();
    assert.equal(opens, 2, "the failed open was not cached");
    assert.equal(pi.opened.length, 1);
  });
});

describe("models per agent", () => {
  it("are told apart by agent and named with it when it is not the default", () => {
    const wf = build(`digraph G { graph [model_stylesheet="* { model: m1; }"] start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a"] b [prompt="b", agent=opencode] start -> a -> b -> exit }`);
    const refs = workflowModels(wf, { inputs: {}, vars: {} });
    assert.deepEqual(refs, [{ model: "m1" }, { agent: "opencode", model: "m1" }]);
    assert.notEqual(modelKey(refs[0]!), modelKey(refs[1]!));
    assert.equal(describeModel(refs[0]!, "pi"), "m1");
    assert.equal(describeModel(refs[1]!, "pi"), "opencode: m1");
    assert.equal(describeModel({}, "pi"), "pi default model");
    assert.equal(describeModel({ agent: "opencode" }, "pi"), "opencode default model");
  });
});

describe("agent-fab check", () => {
  it("reports an agent agent-fab does not have", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-fab-check-"));
    const file = join(dir, "w.dot");
    writeFileSync(file, `digraph W { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a", agent=kiro] start -> a -> exit }`);
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "check", file], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /error line 1: "a": unknown agent "kiro" \(available: pi, opencode, claude\)/);
  });

  it("accepts agent=claude on a node and on the graph", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-fab-check-"));
    const file = join(dir, "claude.dot");
    writeFileSync(file, `digraph W { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a", agent=claude] start -> a -> exit }`);
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "check", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /✓ .*claude\.dot/);
  });

  it("reports a return_to that is no agent stage", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-fab-check-"));
    const file = join(dir, "w.dot");
    writeFileSync(file, `digraph W { graph [return_to=checks] start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] checks [script="true"] start -> a -> checks -> exit }`);
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "check", file], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /error: Graph return_to "checks" is not an agent stage/);
  });
});

describe("built-in backends", () => {
  it("are pi, opencode and claude, the default agent first", () => {
    assert.deepEqual(createBuiltinBackends({ sessionDir: "/tmp/x" }).map((b) => b.id), ["pi", "opencode", "claude"]);
    assert.deepEqual(createBuiltinBackends({ sessionDir: "/tmp/x", defaultAgent: "opencode" }).map((b) => b.id), ["opencode", "pi", "claude"]);
    assert.deepEqual(createBuiltinBackends({ sessionDir: "/tmp/x", defaultAgent: "claude" }).map((b) => b.id), ["claude", "pi", "opencode"]);
    assert.throws(() => createBuiltinBackends({ sessionDir: "/tmp/x", defaultAgent: "kiro" }), /Unknown agent "kiro" \(available: pi, opencode, claude\)/);
  });

  it("are what a board runs, with its default agent first", () => {
    assert.deepEqual(new RunManager({ repo: "/tmp/repo" }).backends.map((b) => b.id), ["pi", "opencode", "claude"]);
    const board = new RunManager({ repo: "/tmp/repo", defaultAgent: "opencode" });
    assert.equal(board.defaultAgent, "opencode");
    const claude = new RunManager({ repo: "/tmp/repo", defaultAgent: "claude" });
    assert.equal(claude.defaultAgent, "claude");
  });

  it("agent-fab refuses an unknown --agent", () => {
    const bin = join(import.meta.dirname, "..", "bin", "agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "--agent", "kiro", "status"], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown agent "kiro" from --agent \(available: pi, opencode, claude\)/);
  });
});
