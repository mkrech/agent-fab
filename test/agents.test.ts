// Agent backends: the agent attribute, validation against a board's backends, routing in the
// executors and the models per backend.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDot } from "../src/dot/parse.ts";
import { type AgentBackend, type LlmSessionOptions, ModelError } from "../src/engine/types.ts";
import { createLocalExecutors, pickBackend } from "../src/exec/local.ts";
import { agentOf, buildWorkflow, str } from "../src/workflow/model.ts";
import { describeModel, modelKey, workflowModels } from "../src/workflow/models.ts";
import { type Diagnostic, validateAgents, validateWorkflow } from "../src/workflow/validate.ts";

const build = (source: string) => buildWorkflow(parseDot(source));
const messages = (ds: Diagnostic[], level: Diagnostic["level"]) => ds.filter((d) => d.level === level).map((d) => d.message);

/** Backend that records what reaches it */
function fakeBackend(id: string, attrs: string[] = []): AgentBackend & { opened: LlmSessionOptions[]; prepared: string[] } {
  const opened: LlmSessionOptions[] = [];
  const prepared: string[] = [];
  return {
    id,
    attrs,
    opened,
    prepared,
    prepare(node) {
      prepared.push(str(node, "prompt") ?? "");
      return { options: { from: id } };
    },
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

  it("refuses a thread whose nodes use different agents", () => {
    const ds = validateWorkflow(
      build(`digraph G { start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a", fidelity=full, thread_id=t]
        b [prompt="b", fidelity=full, thread_id=t, agent=opencode]
        start -> a -> b -> exit }`),
    );
    assert.deepEqual(messages(ds, "error"), [`Thread "t": nodes use different agents ((default), opencode); a thread is one session of one agent`]);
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
    assert.deepEqual(executors.prepareAgent!({ prompt: { value: "p" } } as never, {}, "opencode"), { options: { from: "opencode" } });
  });

  it("refuse an unknown agent with a model error, so the run stops instead of retrying in a loop", () => {
    assert.throws(() => pickBackend([fakeBackend("pi")], "kiro"), (err: Error) => err instanceof ModelError && /Unknown agent "kiro" \(available: pi\)/.test(err.message));
    assert.throws(() => pickBackend([], undefined), ModelError);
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
