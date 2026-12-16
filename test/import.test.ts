// Imports (Fabro: `validate [import="./validate.dot"]`): another workflow file copied into the graph
// at load time, with no boundary at run time.

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { CommandOptions, Executors, RunState } from "../src/engine/types.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { type Workflow, str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function files(map: Record<string, string>): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-import-")));
  roots.push(d);
  for (const [name, text] of Object.entries(map)) writeFileSync(join(d, name), text);
  return d;
}

const CHECKS = `digraph Checks {
  graph [max_node_visits=3, model_stylesheet="* { model: child/m; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  lint  [shape=parallelogram, script="lint"]
  test  [shape=parallelogram, script="test"]
  fix   [prompt="fix {{ inputs.task }}"]
  start -> lint -> test
  test -> exit [condition="outcome=succeeded"]
  test -> fix
  fix -> lint
}`;

const PARENT = (placeholder = 'import="checks.dot"') => `digraph Parent {
  graph [goal="{{ inputs.task }}"]
  start  [shape=Mdiamond]
  exit   [shape=Msquare]
  work   [prompt="work"]
  checks [${placeholder}]
  done   [shape=parallelogram, script="done"]
  broken [shape=parallelogram, script="broken"]
  start -> work -> checks
  checks -> done [condition="outcome=succeeded"]
  checks -> broken [condition="outcome=failed"]
  done -> exit
  broken -> exit
}`;

function load(dir: string, file = "parent.dot") {
  const result = loadWorkflowFile(join(dir, file));
  return { workflow: result.workflow!, errors: result.diagnostics.filter((d) => d.level === "error").map((d) => d.message) };
}

function setup(workflow: Workflow, commands: Record<string, number[]>, outputs: Record<string, string> = {}) {
  const state: RunState = createRunState({
    id: "i1", title: "Calc", workflow, workflowPath: "/tmp/p.dot", repo: "", repoName: "", worktree: "/tmp/w",
    branch: "run/i1", baseBranch: "main", inputs: { task: "Calc" },
  });
  const cmds = Object.fromEntries(Object.entries(commands).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession() {
      return { prompt: async () => ({ text: "ok", aborted: false }), steer: async () => {}, followUp: async () => {}, abort: async () => {}, close: async () => {} };
    },
    async runCommand(options: CommandOptions) {
      const exitCode = cmds[options.script]?.shift() ?? 0;
      return { exitCode, output: outputs[options.script] ?? `${options.script} exit ${exitCode}`, timedOut: false };
    },
  };
  return new WorkflowRunner(workflow, state, executors);
}

const path = (state: RunState) => state.history.map((s) => s.nodeId).join(" ");

describe("import: loading", () => {
  it("copies the file in: prefixed IDs, edges into the placeholder lead to its first step, its exit back to the placeholder", () => {
    const { workflow, errors } = load(files({ "parent.dot": PARENT(), "checks.dot": CHECKS }));
    assert.deepEqual(errors, []);
    for (const id of ["checks.lint", "checks.test", "checks.fix"]) assert.ok(workflow.nodes.has(id), id);
    assert.ok(!workflow.nodes.has("checks.start") && !workflow.nodes.has("checks.exit"));
    assert.ok(workflow.edges.some((e) => e.from === "work" && e.to === "checks.lint"));
    assert.ok(workflow.edges.some((e) => e.from === "checks.test" && e.to === "checks" && e.conditionText === "outcome=succeeded"));
    assert.equal(workflow.nodes.get("checks")!.type, "conditional", "the placeholder passes the outcome on");
    const fix = workflow.nodes.get("checks.fix")!;
    assert.equal(fix.scope, undefined, "ordinary nodes, no boundary at run time");
    assert.equal(str(fix.attrs, "max_visits"), "3");
    assert.equal(str(fix.attrs, "model"), "child/m");
    assert.ok(fix.classes.includes("checks"), "a class named after the placeholder, for the parent's stylesheet");
  });

  it("the placeholder's model and other defaults apply to imported agent and prompt nodes, their own values win", () => {
    const child = CHECKS.replace('model_stylesheet="* { model: child/m; }"', "");
    const { workflow, errors } = load(files({ "parent.dot": PARENT('import="checks.dot", model="parent/m", reasoning_effort="high"'), "checks.dot": child }));
    assert.deepEqual(errors, []);
    assert.equal(str(workflow.nodes.get("checks.fix")!.attrs, "model"), "parent/m");
    assert.equal(str(workflow.nodes.get("checks.fix")!.attrs, "reasoning_effort"), "high");
    assert.equal(str(workflow.nodes.get("checks.lint")!.attrs, "model"), undefined, "only agent and prompt nodes");
  });

  it("reports other attributes, a missing file, a cycle and errors of the imported file", () => {
    assert.match(load(files({ "parent.dot": PARENT('import="checks.dot", max_visits=2'), "checks.dot": CHECKS })).errors.join("\n"), /"checks": max_visits not allowed on an import/);
    assert.match(load(files({ "parent.dot": PARENT('import="nope.dot"') })).errors.join("\n"), /"checks": file nope\.dot not found/);
    const loop = `digraph L { start [shape=Mdiamond] exit [shape=Msquare] again [import="parent.dot"] start -> again -> exit }`;
    assert.match(load(files({ "parent.dot": PARENT('import="loop.dot"'), "loop.dot": loop })).errors.join("\n"), /import cycle \(parent\.dot → loop\.dot → parent\.dot\)/);
    const broken = `digraph B { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="x"] start -> a }`;
    assert.match(load(files({ "parent.dot": PARENT('import="b.dot"'), "b.dot": broken })).errors.join("\n"), /"checks": b\.dot line \d+: Node "a" has no outgoing edge/);
  });

  it("references to the placeholder or the imported start lead to the first step; diagnostics carry the placeholder's line", () => {
    const child = `digraph C { start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a"] p [shape=tab, prompt="p"]
      g [shape=parallelogram, script="g", goal_gate=true, retry_target="start", selection="random"]
      start -> a -> p -> g
      g -> exit [condition="outcome=succeeded"]
      g -> a }`;
    const parent = PARENT('import="c.dot", thread_id="t", fidelity="full"').replace('work   [prompt="work"]', 'work   [prompt="work", retry_target="checks"]');
    const result = loadWorkflowFile(join(files({ "parent.dot": parent, "c.dot": child }), "parent.dot"));
    assert.deepEqual(result.diagnostics.filter((d) => d.level === "error"), []);
    const wf = result.workflow!;
    assert.equal(str(wf.nodes.get("checks.g")!.attrs, "retry_target"), "checks.a", "the imported start means its first step");
    assert.equal(str(wf.nodes.get("work")!.attrs, "retry_target"), "checks.a", "the placeholder means the first step, too");
    assert.equal(str(wf.nodes.get("checks.a")!.attrs, "thread_id"), "t", "the placeholder's thread for agent nodes");
    assert.equal(str(wf.nodes.get("checks.p")!.attrs, "thread_id"), undefined, "prompt nodes run in their own session");
    const placeholderLine = wf.nodes.get("checks")!.line;
    assert.equal(wf.nodes.get("checks.g")!.line, placeholderLine);
    const warning = result.diagnostics.find((d) => /selection="random"/.test(d.message));
    assert.equal(warning?.line, placeholderLine, "a warning about an imported node points to the import in this file");
  });

  it("imports inside imports get both prefixes", () => {
    const outer = `digraph O { start [shape=Mdiamond] exit [shape=Msquare] inner [import="checks.dot"] start -> inner -> exit }`;
    const { workflow, errors } = load(files({ "parent.dot": PARENT('import="outer.dot"'), "outer.dot": outer, "checks.dot": CHECKS }));
    assert.deepEqual(errors, []);
    assert.ok(workflow.nodes.has("checks.inner.lint"));
    assert.ok(workflow.edges.some((e) => e.from === "work" && e.to === "checks.inner.lint"));
  });

  it("the bundled ticket workflows import as they are", () => {
    const parent = `digraph P { graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      build [import="${join(BUNDLED_WORKFLOWS, "versions-ticket.dot")}"]
      polish [import="${join(BUNDLED_WORKFLOWS, "thorough-ticket.dot")}"]
      start -> build
      build -> polish [condition="outcome=succeeded"]
      polish -> exit [condition="outcome=succeeded"] }`;
    const { errors } = load(files({ "parent.dot": parent }));
    assert.deepEqual(errors, []);
  });
});

describe("import: execution", () => {
  it("a condition on an imported node's label follows the node's new name", async () => {
    const child = `digraph C { start [shape=Mdiamond] exit [shape=Msquare] first [script="first", shape=parallelogram, output_schema="routing"]
      second [script="second", shape=parallelogram] redo [script="redo", shape=parallelogram]
      start -> first -> second
      second -> redo [condition="outcome=succeeded && !internal.label.first=Approve"]
      second -> exit
      redo -> exit }`;
    const { workflow, errors } = load(files({ "parent.dot": PARENT(), "checks.dot": child }));
    assert.deepEqual(errors, []);
    assert.equal(workflow.edges.find((e) => e.to === "checks.redo")!.conditionText, "outcome=succeeded && !internal.label.checks.first=Approve");
    for (const [label, want] of [["Approve", "checks.second checks done"], ["Changes", "checks.second checks.redo checks done"]]) {
      const final = await setup(workflow, {}, { first: `{"preferred_next_label": "${label}"}` }).run();
      assert.equal(path(final), `start work checks.first ${want} exit`);
    }
  });

  it("reports a condition on the label of a node that does not exist", () => {
    const child = `digraph C { start [shape=Mdiamond] exit [shape=Msquare] a [script="a"] start -> a a -> exit [condition="internal.label.b=Approve"] a -> exit }`;
    const { errors } = load(files({ "parent.dot": child }));
    assert.match(errors.join(), /internal\.label\.b names no node/);
  });

  it("runs the imported steps as ordinary stages; the placeholder routes on the last step's outcome", async () => {
    const { workflow } = load(files({ "parent.dot": PARENT(), "checks.dot": CHECKS }));
    const final = await setup(workflow, { test: [1, 0] }).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "start work checks.lint checks.test checks.fix checks.lint checks.test checks done exit");
  });

  it("a failed last step reaches the placeholder as failed, and the parent's edges decide", async () => {
    const child = `digraph C { start [shape=Mdiamond] exit [shape=Msquare] test [shape=parallelogram, script="test"] start -> test -> exit }`;
    const { workflow, errors } = load(files({ "parent.dot": PARENT(), "checks.dot": child }));
    assert.deepEqual(errors, []);
    const final = await setup(workflow, { test: [1] }).run();
    assert.equal(path(final), "start work checks.test checks broken exit");
  });
});
