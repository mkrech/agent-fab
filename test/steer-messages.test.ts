// Messages the person sends a running agent (steer and follow-up): kept with the stage that got
// them, shown there, persisted, and given to later stages in their context.

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { formatRunLog, formatStage } from "../src/control/board-tools.ts";
import { runDetails } from "../src/control/protocol.ts";
import { buildDelta, buildPreamble } from "../src/engine/preamble.ts";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { Executors, LlmSessionOptions, RunState, StageRecord } from "../src/engine/types.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const strip = (text: string) => stripTerminalSequences(text);

interface PromptRecord {
  nodeId: string;
  text: string;
  session: number;
  options: LlmSessionOptions;
}

interface FakeAgent {
  prompts: PromptRecord[];
  opened: { nodeId: string; resume: string | undefined; resumed: boolean }[];
  steers: { mode: "steer" | "followUp"; text: string }[];
  release: () => void;
}

function fakeAgent(
  run: RunState,
  onPrompt: (nodeId: string, text: string, call: number, done: () => void) => Promise<{ text: string; aborted: boolean }> | { text: string; aborted: boolean },
  opts: { sessionFound?: boolean; failSteer?: boolean; onSteer?: (mode: "steer" | "followUp", text: string) => void } = {},
): { executors: Executors; rec: FakeAgent } {
  let sessions = 0;
  const rec: FakeAgent = { prompts: [], opened: [], steers: [], release: () => {} };
  const executors: Executors = {
    async openSession(options) {
      const id = ++sessions;
      const resumed = options.resume !== undefined && opts.sessionFound === true;
      rec.opened.push({ nodeId: options.nodeId, resume: options.resume, resumed });
      return {
        resume: options.resume && resumed ? options.resume : `/tmp/session-${id}.jsonl`,
        resumed,
        async prompt(text) {
          const nodeId = run.currentNode ?? options.nodeId;
          const call = rec.prompts.filter((p) => p.nodeId === nodeId).length + 1;
          rec.prompts.push({ nodeId, text, session: id, options });
          return await onPrompt(nodeId, text, call, () => {});
        },
        async steer(text) {
          rec.steers.push({ mode: "steer", text });
          opts.onSteer?.("steer", text);
          if (opts.failSteer) throw new Error("not received");
        },
        async followUp(text) {
          rec.steers.push({ mode: "followUp", text });
          opts.onSteer?.("followUp", text);
          if (opts.failSteer) throw new Error("not received");
        },
        async abort() {
          rec.release();
        },
        async close() {},
      };
    },
    async runCommand() {
      return { exitCode: 0, output: "", timedOut: false };
    },
  };
  return { executors, rec };
}

function setup(source: string, overrides: Partial<RunState> = {}) {
  const loaded = loadWorkflowSource(source);
  assert.ok(loaded.workflow);
  assert.deepEqual(loaded.diagnostics.filter((d) => d.level === "error"), []);
  const workflow = loaded.workflow;
  const state = createRunState({
    id: "r1",
    title: "Task",
    workflow,
    workflowPath: "/tmp/wf.dot",
    repo: "/tmp/repo",
    repoName: "repo",
    worktree: "/tmp/repo-run-r1",
    branch: "run/r1",
    baseBranch: "main",
    inputs: { task: "Task" },
  });
  Object.assign(state, overrides);
  return { workflow, state };
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

const ONE = `digraph One {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Implement"]
  start -> implement -> exit
}`;

describe("messages to a running agent", () => {
  it("keeps steer and follow-up with the stage that got them, in full and in order", async () => {
    const { workflow, state } = setup(ONE);
    const started = deferred<void>();
    let finish = () => {};
    const { executors, rec } = fakeAgent(state, () => {
      started.resolve();
      return new Promise((resolve) => {
        finish = () => resolve({ text: "done", aborted: false });
      });
    });
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await started.promise;

    const first = "Keep the public API\nand add a test (line 2)";
    const second = "Also update the docs";
    assert.equal(await runner.steer(first), true);
    assert.equal(await runner.followUp(second), true);

    const stage = state.history.find((s) => s.nodeId === "implement")!;
    assert.deepEqual(stage.messages, [
      { mode: "steer", text: first },
      { mode: "followUp", text: second },
    ]);
    assert.deepEqual(rec.steers, [
      { mode: "steer", text: first },
      { mode: "followUp", text: second },
    ]);

    finish();
    assert.equal((await running).status, "succeeded");
  });

  it("does not keep a message no agent received", async () => {
    const { workflow, state } = setup(ONE);
    const idle = fakeAgent(state, () => ({ text: "done", aborted: false }));
    const idleRunner = new WorkflowRunner(workflow, state, idle.executors);
    assert.equal(await idleRunner.steer("nobody is running"), false);
    assert.equal(await idleRunner.followUp("still nobody"), false);
    assert.equal(state.history.length, 0);

    const started = deferred<void>();
    let finish = () => {};
    const { executors } = fakeAgent(
      state,
      () => {
        started.resolve();
        return new Promise((resolve) => {
          finish = () => resolve({ text: "done", aborted: false });
        });
      },
      { failSteer: true },
    );
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await started.promise;
    await assert.rejects(runner.steer("lost steer"), /not received/);
    await assert.rejects(runner.followUp("lost follow-up"), /not received/);
    assert.equal(state.history.find((s) => s.nodeId === "implement")?.messages, undefined);
    finish();
    assert.equal((await running).status, "succeeded");
  });

  it("does not show what agent-fab itself sends to an agent as a message from the person", async () => {
    const BUDGET = `digraph Budget {
      graph [goal="g", budget="1s", budget_steer=true]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement"]
      start -> implement -> exit
    }`;
    const { workflow, state } = setup(BUDGET);
    const started = deferred<void>();
    let finish = () => {};
    let now = 0;
    const { executors, rec } = fakeAgent(state, () => {
      started.resolve();
      return new Promise((resolve) => {
        finish = () => resolve({ text: "done", aborted: false });
      });
    });
    const runner = new WorkflowRunner(workflow, state, executors, { budgetTickMs: 5, now: () => now });
    const running = runner.run();
    await started.promise;

    now = 5_000;
    await waitFor(() => rec.steers.some((s) => /time budget is used up/i.test(s.text)));
    runner.requestStop();
    await waitFor(() => rec.steers.some((s) => /stop requested/i.test(s.text)));
    assert.equal(state.history.find((s) => s.nodeId === "implement")?.messages, undefined, "only the person's messages are kept");

    finish();
    await running;
  });

  it("gives later new sessions the messages with the name of the stage that got them, full and in order", async () => {
    const TWO = `digraph Two {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement"]
      review [prompt="Review"]
      start -> implement -> review -> exit
    }`;
    const { workflow, state } = setup(TWO);
    const started = deferred<void>();
    let finish = () => {};
    const { executors, rec } = fakeAgent(state, (nodeId) => {
      if (nodeId === "implement") {
        started.resolve();
        return new Promise((resolve) => {
          finish = () => resolve({ text: "done", aborted: false });
        });
      }
      return { text: "ok", aborted: false };
    });
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await started.promise;

    const first = "Use tabs, not spaces\nfor indentation";
    const second = "Then add the missing test";
    await runner.steer(first);
    await runner.followUp(second);
    finish();
    assert.equal((await running).status, "succeeded");

    const review = rec.prompts.find((p) => p.nodeId === "review")!;
    assert.equal(rec.opened.filter((o) => o.nodeId === "review").length, 1);
    assert.match(review.text, /Context from the run so far/);
    assert.match(review.text, /The person sent implement these messages while it ran/);
    assert.match(review.text, /messages from the person count more than the ticket where they differ/);
    assert.ok(review.text.includes(first), "the first message is in full");
    assert.ok(review.text.includes(second), "the second message is in full");
    assert.ok(review.text.indexOf(first) < review.text.indexOf(second), "in the order they were sent");
    assert.match(review.text, /steer › Use tabs/);
    assert.match(review.text, /follow-up › Then add the missing test/);
  });

  it("gives a continued thread the messages of a stage in between", async () => {
    const THREE = `digraph Three {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      plan [prompt="Plan", thread_id="t", fidelity="full"]
      implement [prompt="Implement"]
      review [prompt="Review", thread_id="t", fidelity="full"]
      start -> plan -> implement -> review -> exit
    }`;
    const { workflow, state } = setup(THREE);
    const started = deferred<void>();
    let finish = () => {};
    const { executors, rec } = fakeAgent(state, (nodeId) => {
      if (nodeId === "implement") {
        started.resolve();
        return new Promise((resolve) => {
          finish = () => resolve({ text: "done", aborted: false });
        });
      }
      return { text: "ok", aborted: false };
    });
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await waitFor(() => rec.prompts.some((p) => p.nodeId === "plan"));
    await started.promise;
    await runner.steer("Keep the CLI flags stable");
    finish();
    assert.equal((await running).status, "succeeded");

    const review = rec.prompts.find((p) => p.nodeId === "review")!;
    assert.match(review.text, /New since your last stage/);
    assert.match(review.text, /The person sent implement these messages while it ran/);
    assert.ok(review.text.includes("Keep the CLI flags stable"));
    assert.equal(rec.opened.filter((o) => o.nodeId === "review").length, 0, "the thread session continued");
  });

  it("does not give an agent the message it got itself a second time in the same session", async () => {
    const TWO = `digraph Two {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement", thread_id="t", fidelity="full"]
      fix [prompt="Fix", thread_id="t", fidelity="full"]
      start -> implement -> fix -> exit
    }`;
    const { workflow, state } = setup(TWO);
    const started = deferred<void>();
    let finish = () => {};
    const { executors, rec } = fakeAgent(state, (nodeId) => {
      if (nodeId === "implement") {
        started.resolve();
        return new Promise((resolve) => {
          finish = () => resolve({ text: "done", aborted: false });
        });
      }
      return { text: "ok", aborted: false };
    });
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await started.promise;
    const onlyForImplement = "Only implement was told this";
    await runner.steer(onlyForImplement);
    finish();
    assert.equal((await running).status, "succeeded");

    const fix = rec.prompts.find((p) => p.nodeId === "fix")!;
    assert.ok(!fix.text.includes(onlyForImplement), "the same session does not get its own message again");
    assert.equal(rec.opened.length, 1, "fix continued the thread session");
  });

  it("gives a new session the messages when the thread session is lost", async () => {
    const ONE_THREAD = `digraph One {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement", thread_id="impl", fidelity="full"]
      start -> implement -> exit
    }`;
    const { workflow, state } = setup(ONE_THREAD);
    const started = deferred<void>();
    let finish = () => {};
    const first = fakeAgent(state, () => {
      started.resolve();
      return new Promise((resolve) => {
        finish = () => resolve({ text: "done", aborted: false });
      });
    });
    const firstRunner = new WorkflowRunner(workflow, state, first.executors);
    const running = firstRunner.run();
    await started.promise;
    const message = "Change the task: use the metric system";
    assert.equal(await firstRunner.steer(message), true);
    finish();
    assert.equal((await running).status, "succeeded");

    // A second runner (as after a restart) returns the run and opens the thread again, but the
    // saved session is gone, so the new session gets a summary preamble with the message.
    const second = fakeAgent(state, () => ({ text: "done", aborted: false }), { sessionFound: false });
    const returned = new WorkflowRunner(workflow, state, second.executors, { returnNotes: "do it again" });
    const final = await returned.run();
    assert.equal(final.status, "succeeded", final.error);
    const implement = second.rec.prompts.find((p) => p.nodeId === "implement")!;
    assert.match(implement.text, /Context from the run so far/);
    assert.match(implement.text, /The person sent implement these messages while it ran/);
    assert.ok(implement.text.includes(message));
  });

  it("shows the messages at their stage in the details and in agent-fab log", async () => {
    const { workflow, state } = setup(ONE);
    const started = deferred<void>();
    let finish = () => {};
    const { executors } = fakeAgent(state, () => {
      started.resolve();
      return new Promise((resolve) => {
        finish = () => resolve({ text: "done", aborted: false });
      });
    });
    const runner = new WorkflowRunner(workflow, state, executors);
    const running = runner.run();
    await started.promise;
    await runner.steer("Use the existing helper");
    await runner.followUp("And name it clearly");
    finish();
    assert.equal((await running).status, "succeeded");

    const index = state.history.findIndex((s) => s.nodeId === "implement");
    const detail = strip(renderDetail({ run: state, stageIndex: index, scroll: 0, unvisited: [], now: Date.now() }, 200, 60).join("\n"));
    assert.match(detail, /Messages from you/);
    assert.ok(detail.includes("Use the existing helper"));
    assert.ok(detail.includes("And name it clearly"));
    assert.ok(detail.indexOf("Use the existing helper") < detail.indexOf("And name it clearly"));

    const stage = state.history[index]!;
    const formatted = strip(formatStage(stage, Date.now()).join("\n"));
    assert.match(formatted, /steer: Use the existing helper/);
    assert.match(formatted, /follow-up: And name it clearly/);
    const log = strip(formatRunLog("app", runDetails(state), 60));
    assert.ok(log.includes("steer: Use the existing helper"));
    assert.ok(log.includes("follow-up: And name it clearly"));
    assert.ok(log.indexOf("steer: Use the existing helper") < log.indexOf("follow-up: And name it clearly"));
  });

  it("keeps the messages after a restart of the daemon", async () => {
    const repo = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-messages-")));
    roots.push(repo);
    const workflowPath = join(repo, "one.dot");
    writeFileSync(workflowPath, ONE);
    let release = () => {};
    const executors = (): Executors => ({
      async openSession() {
        return {
          async prompt() {
            return new Promise((resolve) => {
              release = () => resolve({ text: "done", aborted: false });
            });
          },
          async steer() {},
          async followUp() {},
          async abort() {
            release();
          },
          async close() {},
        };
      },
      async runCommand() {
        return { exitCode: 0, output: "", timedOut: false };
      },
    });
    const manager = new RunManager({ repo, noGit: true, executors });
    const created = await manager.createRun(workflowPath, "Task", { task: "Task" });
    await waitFor(() => manager.canSteer(created.id));
    const first = "First message\nin full";
    const second = "Second message";
    assert.equal(await manager.steer(created.id, first), true);
    assert.equal(await manager.steer(created.id, second, "followUp"), true);
    const stage = manager.get(created.id)!.state.history.find((s) => s.nodeId === "implement")!;
    assert.deepEqual(stage.messages, [
      { mode: "steer", text: first },
      { mode: "followUp", text: second },
    ]);

    await manager.shutdown();
    const again = new RunManager({ repo, noGit: true, executors });
    again.loadPersisted();
    const restored = again.get(created.id)!.state;
    assert.deepEqual(restored.history.find((s) => s.nodeId === "implement")?.messages, [
      { mode: "steer", text: first },
      { mode: "followUp", text: second },
    ]);
    await again.shutdown();
  });

  it("leaves the prompts of runs without messages as they were", () => {
    const history: StageRecord[] = [
      { nodeId: "implement", type: "agent", label: "Implement", visit: 1, status: "succeeded", startedAt: 0, endedAt: 1 },
      { nodeId: "return", type: "note", label: "Returned with notes", visit: 1, status: "succeeded", startedAt: 1, endedAt: 1, summary: "returned to implement", notes: "notes only" },
      { nodeId: "review", type: "agent", label: "Review", visit: 1, status: "succeeded", startedAt: 2, endedAt: 3 },
    ];
    const state = {
      id: "r1",
      workflowName: "W",
      goal: "g",
      branch: "run/r1",
      baseBranch: "main",
      history,
      context: { "response.review": "ok" },
    } as unknown as RunState;
    const preamble = buildPreamble(state, "compact");
    assert.doesNotMatch(preamble, /The person sent|Messages from/);
    assert.match(preamble, /The run was returned to implement with these notes from the person:\nnotes only/);
    const delta = buildDelta(state, 1, 3)!;
    assert.doesNotMatch(delta, /The person sent|Messages from/);
    assert.match(delta, /The run was returned to implement with these notes from the person:\nnotes only/);
  });
});
