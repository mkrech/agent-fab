import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { CommandOptions, Executors, RunState } from "../src/engine/types.ts";
import { runKeys } from "../src/tui/list-view.ts";
import { attachDelivery, loadRunWorkflow, loadWorkflowFile, loadWorkflowSource } from "../src/workflow/load.ts";

const BUNDLED_DELIVERY = join(BUNDLED_WORKFLOWS, "lib", "deliver-pr.dot");

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/**
 * Delivery whose commands are told apart by their text ("open-pr", "wait-ci", "fix-ci"); like
 * deliver-pr, a red CI (label ci_red) goes to a fix stage with max_visits=1, then back to pr
 */
function deliveryFile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-delivery-")));
  roots.push(dir);
  const path = join(dir, "deliver.dot");
  writeFileSync(
    path,
    `digraph D {
      start [shape=Mdiamond] exit [shape=Msquare]
      pr [script="open-pr", output_schema="routing"]
      ci [script="wait-ci", output_schema="routing"]
      fix [script="fix-ci", max_visits=1]
      start -> pr
      pr -> ci [condition="outcome=succeeded"]
      ci -> exit [condition="outcome=succeeded"]
      ci -> fix [condition="preferred_label=ci_red"]
      fix -> pr
    }`,
  );
  return path;
}

const WORK = (graph = "") => `digraph W {
  graph [goal="{{ inputs.task }}"${graph}]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [script="work"]
  start -> work
  work -> exit
}`;

type Outputs = Record<string, { exitCode: number; output: string }[]>;

function setup(
  source: string,
  outputs: Outputs,
  opts: { deliver?: boolean; state?: RunState; hangCi?: boolean; hasChanges?: () => Promise<boolean> } = {},
) {
  const { workflow, diagnostics } = loadWorkflowSource(source);
  assert.ok(workflow);
  assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  assert.deepEqual(attachDelivery(workflow, deliveryFile()), []);
  const state =
    opts.state ??
    createRunState({
      id: "d1", title: "T", workflow, workflowPath: "/tmp/w.dot", repo: "", repoName: "", worktree: "/tmp/w",
      branch: "run/d1", baseBranch: "main", inputs: { task: "T" },
    });
  const commands: string[] = [];
  const hang = { on: opts.hangCi === true };
  const queues = Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession() {
      throw new Error("no LLM in these tests");
    },
    async runCommand(options: CommandOptions) {
      commands.push(options.script);
      const next = queues[options.script]?.shift();
      if (next) return { ...next, timedOut: false };
      if (options.script === "wait-ci" && hang.on) {
        // like a long CI wait: ends only when the run is cancelled
        await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
        return { exitCode: 143, output: "cancelled", timedOut: false };
      }
      const defaults: Record<string, string> = {
        "open-pr": '{"outcome":"succeeded","context_updates":{"pr_url":"https://github.com/o/r/pull/7"}}',
        "wait-ci": '{"outcome":"succeeded"}',
      };
      return { exitCode: 0, output: defaults[options.script] ?? "ok", timedOut: false };
    },
    checkpoint: async () => true,
    head: async () => "c1",
    tag: async () => "c1",
  };
  const options = { ...(opts.deliver ? { deliver: true } : {}), ...(opts.hasChanges ? { hasChanges: opts.hasChanges } : {}) };
  return { runner: new WorkflowRunner(workflow, state, executors, options), state, commands, workflow };
}

describe("delivery: attached at load time", () => {
  it("adds an unreachable house node with the child and an edge to the exit", () => {
    const load = loadRunWorkflow(join(BUNDLED_WORKFLOWS, "quick-ticket.dot"), BUNDLED_DELIVERY);
    assert.deepEqual(load.diagnostics, []);
    const wf = load.workflow!;
    assert.equal(wf.delivery, "deliver");
    for (const id of ["deliver/pr", "deliver/ci", "deliver/fix_ci"]) assert.ok(wf.nodes.has(id), id);
    assert.ok(!wf.edges.some((e) => e.to === "deliver/start" && !e.from.startsWith("deliver")), "nothing leads into it");
    assert.ok(wf.edges.some((e) => e.from === "deliver" && e.to === "exit" && e.conditionText === "outcome=succeeded"));
  });

  it("picks another node ID if the workflow has a node called deliver", () => {
    const { workflow } = loadWorkflowSource(WORK().replace('work [script="work"]', 'work [script="work"] deliver [script="other"]').replace("work -> exit", "work -> deliver -> exit"));
    assert.deepEqual(attachDelivery(workflow!, BUNDLED_DELIVERY), []);
    assert.equal(workflow!.delivery, "deliver_pr");
    assert.ok(workflow!.nodes.has("deliver_pr/pr"));
  });

  it("a missing delivery file is a warning; the workflow loads without delivery", () => {
    const load = loadRunWorkflow(join(BUNDLED_WORKFLOWS, "quick-ticket.dot"), "/nonexistent/deliver-pr.dot");
    assert.equal(load.workflow!.delivery, undefined);
    assert.match(load.diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n"), /^warning: Delivery as PR\/MR unavailable/);
  });

  it("the start dialog and agent-fab check see the workflow without delivery", () => {
    assert.equal(loadWorkflowFile(join(BUNDLED_WORKFLOWS, "quick-ticket.dot")).workflow!.delivery, undefined);
  });

  it("pull_request must be true or false", () => {
    const { diagnostics } = loadWorkflowSource(WORK(", pull_request=yes"));
    assert.match(diagnostics.map((d) => d.message).join("\n"), /pull_request must be true or false/);
  });
});

describe("delivery: pull_request=true", () => {
  it("continues with the delivery after a successful run", async () => {
    const { runner, commands } = setup(WORK(", pull_request=true"), {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(commands, ["work", "open-pr", "wait-ci"]);
    assert.equal(final.context.pr_url, "https://github.com/o/r/pull/7");
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "work", "deliver/start", "deliver/pr", "deliver/ci", "deliver", "exit"]);
  });

  it("does not deliver a run that reached the exit after a failed stage", async () => {
    const { runner, commands } = setup(WORK(", pull_request=true"), { work: [{ exitCode: 1, output: "FAIL: broken" }] });
    const final = await runner.run();
    assert.deepEqual(commands, ["work"]);
    assert.equal(final.context.pr_url, undefined);
  });

  it("refuses auto-delivery for a sandboxed run with a message that it is not available yet", async () => {
    const source = WORK(", pull_request=true");
    const loaded = loadWorkflowSource(source);
    assert.ok(loaded.workflow);
    const state = createRunState({
      id: "d1", title: "T", workflow: loaded.workflow, workflowPath: "/tmp/w.dot", repo: "", repoName: "", worktree: "/tmp/w",
      branch: "run/d1", baseBranch: "main", inputs: { task: "T" }, sandbox: "srt",
    });
    const { runner, commands } = setup(source, {}, { state });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /pull_request=true[\s\S]*sandboxed run[\s\S]*not available yet/);
    assert.doesNotMatch(final.error ?? "", /ticket \d+/);
    assert.deepEqual(commands, ["work"], "no delivery command ran in the sandbox");
  });

  it("without pull_request nothing is delivered", async () => {
    const { runner, commands } = setup(WORK(), {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded");
    assert.deepEqual(commands, ["work"]);
  });

  it("a failed delivery fails the run and does not jump to the graph's retry target", async () => {
    const { runner, commands } = setup(WORK(', pull_request=true, retry_target="work"'), {
      "open-pr": [{ exitCode: 1, output: "FAIL: gh is not logged in" }],
    });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Delivery as PR/MR failed: deliver/pr: gh is not logged in", "stage and reason, no graph jargon");
    assert.deepEqual(commands, ["work", "open-pr"]);
  });
});

describe("delivery: a finished run (key p)", () => {
  it("delivers a succeeded run without running its workflow again", async () => {
    const first = setup(WORK(), {});
    const done = await first.runner.run();
    assert.equal(done.status, "succeeded");
    const again = setup(WORK(), {}, { deliver: true, state: done });
    const final = await again.runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(again.commands, ["open-pr", "wait-ci"]);
    assert.equal(final.context.pr_url, "https://github.com/o/r/pull/7");
    assert.equal(final.history.at(-1)?.nodeId, "exit");
  });

  it("p works with max_node_visits=1 after a successful run (the exit was visited already)", async () => {
    const graph = ", max_node_visits=1";
    const first = setup(WORK(graph), {});
    const done = await first.runner.run();
    assert.equal(done.status, "succeeded", done.error);
    assert.equal(done.visits.exit, 1);
    const again = setup(WORK(graph), {}, { deliver: true, state: done });
    const final = await again.runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.context.pr_url, "https://github.com/o/r/pull/7");
  });

  it("pull_request=true works with max_node_visits=1", async () => {
    const { runner } = setup(WORK(", pull_request=true, max_node_visits=1"), {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.context.pr_url, "https://github.com/o/r/pull/7");
  });

  it("repeated retries with p are not limited by max_node_visits of the graph", async () => {
    let state: RunState | undefined;
    const graph = ", pull_request=true, max_node_visits=2";
    const first = setup(WORK(graph), { "open-pr": [{ exitCode: 1, output: "FAIL: no" }] });
    state = await first.runner.run();
    for (let i = 0; i < 3; i++) {
      const retry = setup(WORK(graph), { "open-pr": [{ exitCode: 1, output: "FAIL: no" }] }, { deliver: true, state });
      state = await retry.runner.run();
      assert.match(state.error ?? "", /Delivery as PR\/MR failed: .*no/, `attempt ${i + 2}`);
    }
    const last = setup(WORK(graph), {}, { deliver: true, state });
    const final = await last.runner.run();
    assert.equal(final.status, "succeeded", final.error);
  });

  it("tries a failed delivery again from its start", async () => {
    const first = setup(WORK(", pull_request=true"), { "wait-ci": [{ exitCode: 1, output: "FAIL: CI red" }] });
    const failed = await first.runner.run();
    assert.equal(failed.status, "failed");
    assert.equal(failed.currentNode, "deliver/ci", "the stage of the delivery that failed");
    const retry = setup(WORK(", pull_request=true"), {}, { deliver: true, state: failed });
    const final = await retry.runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.error, undefined);
    assert.deepEqual(retry.commands, ["open-pr", "wait-ci"]);
  });
});

const RED_CI = { exitCode: 1, output: 'FAIL: CI red\n{"outcome":"failed","preferred_next_label":"ci_red"}' };

describe("delivery: pull_request=true and changes", () => {
  it("skips a run without changes, as Fabro does", async () => {
    const { runner, commands, state } = setup(WORK(", pull_request=true"), {}, { hasChanges: async () => false });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(commands, ["work"]);
    assert.equal(state.context.pr_url, undefined);
  });

  it("delivers when the check for changes fails (pr-create.sh refuses an empty branch anyway)", async () => {
    const { runner, commands } = setup(WORK(", pull_request=true"), {}, {
      hasChanges: async () => {
        throw new Error("git broke");
      },
    });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(commands, ["work", "open-pr", "wait-ci"]);
  });
});

describe("delivery: demo", () => {
  it("the demo executors answer the delivery scripts with routing JSON, so p works there", async () => {
    const { demoExecutors } = await import("../src/demo.ts");
    const { extractDirective } = await import("../src/workflow/routing.ts");
    const { runner } = setup(WORK(), {});
    const state = await runner.run();
    const exec = demoExecutors(state);
    const script = (name: string) => readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "forge", name), "utf8");
    const base = { cwd: "/tmp", language: "shell" as const, signal: new AbortController().signal, onOutput: () => {} };
    const pr = await exec.runCommand({ ...base, script: script("pr-create.sh") });
    assert.equal(pr.exitCode, 0);
    assert.match(String(extractDirective(pr.output).directive?.context_updates?.pr_url), /^https:\/\/github\.com\/example\//);
    const ci = await exec.runCommand({ ...base, script: script("ci-wait.sh") });
    assert.equal(ci.exitCode, 0);
    assert.equal(extractDirective(ci.output).directive?.outcome, "succeeded");
    // an own GitLab-only delivery is recognised too
    const mr = await exec.runCommand({ ...base, script: 'glab mr create --source-branch "$b" --yes' });
    assert.ok(extractDirective(mr.output).directive?.context_updates?.pr_url);
    const pipeline = await exec.runCommand({ ...base, script: 'glab api "projects/:id/pipelines" --method GET' });
    assert.equal(extractDirective(pipeline.output).directive?.outcome, "succeeded");
  });
});

describe("delivery: error text", () => {
  it("a failed delivery says which stage failed and why, without graph jargon", async () => {
    const { runner } = setup(WORK(", pull_request=true"), { "open-pr": [{ exitCode: 1, output: "FAIL: gh is not logged in" }] });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Delivery as PR/MR failed: deliver/pr: gh is not logged in");
  });
});

describe("delivery: retries and resume", () => {
  it("a retry with p starts the CI fix rounds afresh (max_visits of the fix stage)", async () => {
    const first = setup(WORK(", pull_request=true"), { "wait-ci": [RED_CI, RED_CI] });
    const failed = await first.runner.run();
    assert.equal(failed.status, "failed");
    assert.deepEqual(first.commands, ["work", "open-pr", "wait-ci", "fix-ci", "open-pr", "wait-ci"], "the second red CI exceeds max_visits=1 of fix");
    const retry = setup(WORK(", pull_request=true"), { "wait-ci": [RED_CI] }, { deliver: true, state: failed });
    const final = await retry.runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(retry.commands, ["open-pr", "wait-ci", "fix-ci", "open-pr", "wait-ci"]);
  });

  it("a run cancelled during its delivery resumes there, still without the time budget", async () => {
    const graph = ', pull_request=true, budget="1h"';
    const first = setup(WORK(graph), {}, { hangCi: true });
    const done = first.runner.run();
    const end = Date.now() + 2000;
    while (first.state.currentNode !== "deliver/ci") {
      if (Date.now() > end) throw new Error(`not in the CI wait: ${first.state.currentNode}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(first.state.budgetMs, undefined, "the delivery runs without the budget");
    await first.runner.cancel();
    const cancelled = await done;
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.currentNode, "deliver/ci");

    const resumed = setup(WORK(graph), {}, { state: cancelled });
    assert.ok(resumed.runner.resuming);
    const final = await resumed.runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(resumed.commands, ["wait-ci"], "only the interrupted CI wait runs again");
    assert.equal(final.budgetMs, undefined);
    assert.equal(final.context.pr_url, "https://github.com/o/r/pull/7");
  });
});

describe("delivery: pull_request=true does not deliver", () => {
  it("runs with versions (they are merged with m)", async () => {
    const source = WORK(", pull_request=true").replace('work [script="work"]', 'work [script="work", version=true]');
    const { runner, commands } = setup(source, {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.versions?.length, 1);
    assert.deepEqual(commands, ["work"]);
    assert.equal(final.context.pr_url, undefined);
  });

});

describe("delivery: blockers from the run state", () => {
  it("a run that reached the exit after a failed stage cannot be delivered with p either", async () => {
    const { deliveryStateBlocker } = await import("../src/engine/state.ts");
    const { runner } = setup(WORK(), { work: [{ exitCode: 1, output: "FAIL: broken" }] });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", "the top level ends succeeded, as before");
    assert.match(deliveryStateBlocker(final) ?? "", /reached the exit after the failed stage work/);
  });
});

describe("delivery: load edge cases", () => {
  it("pull_request=true in the delivery file itself is reported as ignored", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-delivery-")));
    roots.push(dir);
    const path = join(dir, "deliver.dot");
    writeFileSync(path, `digraph D { graph [pull_request=true] start [shape=Mdiamond] exit [shape=Msquare] start -> exit }`);
    const load = loadRunWorkflow(join(BUNDLED_WORKFLOWS, "quick-ticket.dot"), path);
    assert.ok(load.workflow!.delivery, "attached anyway");
    assert.match(load.diagnostics.map((d) => d.message).join("\n"), /pull_request=true in .* is ignored/);
  });

  it("a workflow cannot embed another one (shape=house) since 0.8.0", () => {
    const { diagnostics } = loadWorkflowSource(`digraph G { start [shape=Mdiamond] exit [shape=Msquare]
      sub [shape=house, stack.child_workflow="${BUNDLED_DELIVERY}"]
      start -> sub
      sub -> exit [condition="outcome=succeeded"] }`);
    assert.match(diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n"), /^error: "sub": sub-workflows with shape=house are no longer supported since agent-fab 0.8.0/m);
  });


  it("a directory instead of a delivery file is a warning, not a crash", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-delivery-")));
    roots.push(dir);
    const load = loadRunWorkflow(join(BUNDLED_WORKFLOWS, "quick-ticket.dot"), dir);
    assert.equal(load.workflow!.delivery, undefined);
    assert.match(load.diagnostics.map((d) => d.message).join("\n"), /Delivery as PR\/MR unavailable/);
  });
});

/** The keys the list offers to close or go on with a run, e.g. "m p d" */
const keysOf = (state: RunState) =>
  runKeys(state)
    .map((k) => k.split(" ")[0]!)
    .filter((k) => "mprud".includes(k))
    .join(" ");

describe("delivery: the list's keys", () => {
  it("offers p on successful runs without PR and without versions", async () => {
    const { runner } = setup(WORK(), {});
    const done = await runner.run();
    assert.equal(keysOf(done), "m p d");
    done.versions = [{ n: 1, tag: "t", commit: "c", at: 0 } as never];
    assert.doesNotMatch(keysOf(done), /p/);
    done.versions = [];
    done.context.pr_url = "https://github.com/o/r/pull/7";
    assert.equal(keysOf(done), "d");
  });

  it("after a failed delivery: p to retry, m only while no request was opened", async () => {
    const { runner } = setup(WORK(", pull_request=true"), { "open-pr": [{ exitCode: 1, output: "FAIL: push rejected" }] });
    const failed = await runner.run();
    assert.equal(failed.status, "failed");
    assert.equal(keysOf(failed), "m p d");
    failed.context.pr_url = "https://github.com/o/r/pull/7";
    assert.equal(keysOf(failed), "p d");
  });

  it("a run cancelled in its delivery offers r, also with an open request", async () => {
    const { runner } = setup(WORK(), {});
    const state = await runner.run();
    state.status = "cancelled";
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.equal(keysOf(state), "r d");
    state.status = "interrupted";
    assert.equal(keysOf(state), "r d");
  });

  it("no p for a run whose diff is empty (p would refuse it)", async () => {
    const { runner } = setup(WORK(), {});
    const state = await runner.run();
    state.diff = { files: 0, added: 0, removed: 0 };
    assert.equal(keysOf(state), "m d");
    state.diff = { files: 1, added: 1, removed: 0 };
    assert.equal(keysOf(state), "m p d");
  });

  it("not after the exit was reached over a failed stage", async () => {
    const { runner } = setup(WORK(), { work: [{ exitCode: 1, output: "FAIL: broken" }] });
    const final = await runner.run();
    assert.doesNotMatch(keysOf(final), /p/);
  });
});
