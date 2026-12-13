// The attached update and delivery (lib/update.dot, lib/deliver-pr.dot): expanded into the graph at
// load time with their own graph defaults; plus goal gates of the workflow itself.

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type RunnerOptions, WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { CommandOptions, Executors, RunState } from "../src/engine/types.ts";
import { loadRunWorkflow, loadWorkflowFile } from "../src/workflow/load.ts";
import type { Workflow } from "../src/workflow/model.ts";
import { str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function files(map: Record<string, string>): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-attached-")));
  roots.push(d);
  for (const [name, text] of Object.entries(map)) writeFileSync(join(d, name), text);
  return d;
}

const UPDATE = `digraph Update {
  graph [goal="Up to date with {{ inputs.base }}", max_node_visits=2, default_fidelity="full", default_thread="work", model_stylesheet="* { model: child/m; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  merge [shape=parallelogram, script="merge"]
  fix   [prompt="Fix after merging {{ inputs.base }} for {{ inputs.task }} ({{ goal }})"]
  start -> merge
  merge -> exit [condition="outcome=succeeded"]
  merge -> fix
  fix -> merge
}`;

const WORK = `digraph Work {
  graph [goal="{{ inputs.task }}", model_stylesheet="* { model: parent/m; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  work  [prompt="work"]
  start -> work -> exit
}`;

interface Mock {
  llm?: Record<string, string[]>;
  commands?: Record<string, number[]>;
}

function setup(workflow: Workflow, mock: Mock, options: RunnerOptions = {}) {
  const state: RunState = createRunState({
    id: "s1", title: "Calc", workflow, workflowPath: "/tmp/p.dot", repo: "", repoName: "", worktree: "/tmp/w",
    branch: "run/s1", baseBranch: "main", inputs: { task: "Calc" },
  });
  const prompts: { nodeId: string; text: string; model?: string }[] = [];
  const sessions: string[] = [];
  const llm = Object.fromEntries(Object.entries(mock.llm ?? {}).map(([k, v]) => [k, [...v]]));
  const cmds = Object.fromEntries(Object.entries(mock.commands ?? {}).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession(options) {
      sessions.push(options.nodeId);
      return {
        async prompt(text) {
          const nodeId = state.currentNode ?? options.nodeId;
          prompts.push({ nodeId, text, ...(options.model ? { model: options.model } : {}) });
          return { text: llm[nodeId]?.shift() ?? "ok", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    async runCommand(options: CommandOptions) {
      const exitCode = cmds[options.script]?.shift() ?? 0;
      return { exitCode, output: `${options.script} exit ${exitCode}`, timedOut: false };
    },
  };
  return { runner: new WorkflowRunner(workflow, state, executors, options), state, prompts, sessions, executors };
}

function load(dir: string, file: string) {
  return loadWorkflowFile(join(dir, file)).workflow!;
}

const path = (state: RunState) => state.history.map((s) => s.nodeId).join(" ");

function attached() {
  const dir = files({ "work.dot": WORK, "update.dot": UPDATE });
  const load = loadRunWorkflow(join(dir, "work.dot"), undefined, join(dir, "update.dot"));
  assert.deepEqual(load.diagnostics, []);
  return load.workflow!;
}

describe("attached update: loading", () => {
  it("expands the child with prefixed IDs and its own graph defaults; nothing leads into it", () => {
    const workflow = attached();
    assert.equal(workflow.update, "update");
    for (const id of ["update/start", "update/merge", "update/fix"]) assert.ok(workflow.nodes.has(id), id);
    assert.ok(!workflow.nodes.has("update/exit"), "the child's exit becomes the house node");
    assert.ok(!workflow.edges.some((e) => e.to.startsWith("update") && !e.from.startsWith("update")), "nothing leads into it");
    assert.ok(workflow.edges.some((e) => e.from === "update/merge" && e.to === "update" && e.conditionText === "outcome=succeeded"));
    assert.ok(workflow.edges.some((e) => e.from === "update" && e.to === "exit"));
    const fix = workflow.nodes.get("update/fix")!;
    assert.deepEqual(fix.scope, ["update"]);
    assert.equal(fix.localId, "fix");
    assert.equal(str(fix.attrs, "max_visits"), "2", "max_node_visits of the child applies to its nodes");
    assert.equal(str(fix.attrs, "model"), "child/m", "its own stylesheet, applied at load time");
    assert.deepEqual(workflow.subflows!.get("update")!.inputs, { task: "{{ inputs.task }}", base: "{{ context.update_base }}" });
  });
});

describe("attached update: execution", () => {
  it("runs from the child's start with the mapped inputs and its own goal, never the run's stylesheet", async () => {
    const { runner, prompts } = setup(attached(), { commands: { merge: [1, 0] } }, { update: true });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "update/start update/merge update/fix update/merge update exit");
    const fix = prompts.find((p) => p.nodeId === "update/fix")!;
    assert.match(fix.text, /Fix after merging main for Calc \(Up to date with main\)/);
    assert.equal(fix.model, "child/m");
  });

  it("every update begins fresh: its visit limits count per update, not across updates", async () => {
    const workflow = attached();
    // max_node_visits=2 of the update: each update visits merge twice
    const { state, executors } = setup(workflow, { commands: { merge: [1, 0, 1, 0, 1, 0] } });
    for (let i = 1; i <= 3; i++) {
      const final = await new WorkflowRunner(workflow, state, executors, { update: true }).run();
      assert.equal(final.status, "succeeded", `update ${i}: ${final.error}`);
    }
  });

  it("a failure in the child ends the run with the update's name", async () => {
    const { runner } = setup(attached(), { commands: { merge: [1, 1, 1] } }, { update: true });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /^Update with main failed: Node "update\/merge" visited 2×/);
  });
});

describe("goal gates of the workflow", () => {
  it("a goal gate whose retry_target is the exit fails the run instead of looping", async () => {
    const workflow = load(files({ "flat.dot": `digraph F { start [shape=Mdiamond]; exit [shape=Msquare]
      g [shape=parallelogram, script="gate", goal_gate=true, retry_target="exit"]
      start -> g -> exit }` }), "flat.dot");
    const { runner } = setup(workflow, { commands: { gate: [1] } });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /Goal gate "g" not met/);
  });

  it("a goal gate retrying at the start loops over the workflow, bounded by max_node_visits", async () => {
    const workflow = load(files({ "flat.dot": `digraph F { graph [max_node_visits=2]
      start [shape=Mdiamond]; exit [shape=Msquare]
      g [shape=parallelogram, script="gate", goal_gate=true, retry_target="start"]
      start -> g -> exit }` }), "flat.dot");
    const { runner } = setup(workflow, { commands: { gate: [1, 1, 1] } });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(path(final), "start g start g");
    assert.match(final.error ?? "", /Node "start" visited 2× \(graph limit 2\)/);
  });
});
