import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import { type CommandOptions, type Executors, type LlmSession, type LlmSessionOptions, type LogEntry, ModelError, type RunState } from "../src/engine/types.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { columnFor } from "../src/board/columns.ts";

interface Script {
  /** Answers per node ID, in order */
  llm?: Record<string, string[]>;
  /** Exit codes per script text, in order */
  commands?: Record<string, number[]>;
  /** Nodes whose prompt hangs until cancelled (to interrupt in the middle of a stage) */
  hang?: string[];
  /** Nodes whose model call fails (like a 403 from the provider) */
  modelError?: string[];
  /** Nodes whose model call fails this many times (like a 429), then answers */
  modelErrors?: Record<string, number>;
  /** Nodes whose prompt throws a plain error this many times (so the node retries) */
  failures?: Record<string, number>;
  /** Model the fake agent reports (provider/model), called when a session opens or a stage starts; undefined: silent */
  sessionModel?: (nodeId: string, sessionCount: number) => string | undefined;
}

interface Recorder {
  prompts: { nodeId: string; text: string; options: LlmSessionOptions }[];
  sessionsOpened: string[];
  sessionsClosed: number;
  commands: string[];
  envs: (Record<string, string> | undefined)[];
  checkpoints: string[];
}

/** Mock executors; currentNode returns the node that is running (thread sessions serve several) */
function mockExecutors(
  script: Script,
  currentNode: () => string,
  opts: { resumable?: boolean } = {},
): { executors: Executors; rec: Recorder } {
  const rec: Recorder = { prompts: [], sessionsOpened: [], sessionsClosed: 0, commands: [], envs: [], checkpoints: [] };
  const llm = Object.fromEntries(Object.entries(script.llm ?? {}).map(([k, v]) => [k, [...v]]));
  const cmds = Object.fromEntries(Object.entries(script.commands ?? {}).map(([k, v]) => [k, [...v]]));
  const errors = { ...script.modelErrors };
  const failures = { ...script.failures };
  const executors: Executors = {
    async openSession(options) {
      rec.sessionsOpened.push(options.nodeId);
      const resumed = options.resume !== undefined && opts.resumable === true;
      let release: (() => void) | undefined;
      const session: LlmSession = {
        resume: resumed ? options.resume! : `/tmp/sessions/${options.nodeId}-${rec.sessionsOpened.length}.jsonl`,
        resumed,
        model: script.sessionModel?.(currentNode() || options.nodeId, rec.sessionsOpened.length),
        async refreshModel() {
          const model = script.sessionModel?.(currentNode() || options.nodeId, rec.sessionsOpened.length);
          if (model !== undefined) (session as { model?: string }).model = model;
        },
        async prompt(text) {
          const nodeId = currentNode() || options.nodeId;
          rec.prompts.push({ nodeId, text, options });
          if (script.hang?.includes(nodeId)) {
            await new Promise<void>((resolve) => (release = resolve));
            return { text: "", aborted: true };
          }
          if (script.modelError?.includes(nodeId)) throw new ModelError("Model call failed: 403 Forbidden");
          if ((failures[nodeId] ?? 0) > 0) {
            failures[nodeId]!--;
            throw new Error("boom");
          }
          if ((errors[nodeId] ?? 0) > 0) {
            errors[nodeId]!--;
            throw new ModelError("Model call failed: 429 Too Many Requests");
          }
          const answers = llm[nodeId];
          const answer = answers && answers.length > 0 ? answers.shift()! : "ok";
          options.onStats({ tokens: 100, cost: 0.01 });
          return { text: answer, aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          release?.();
        },
        async close() {
          rec.sessionsClosed++;
        },
      };
      return session;
    },
    async runCommand(options: CommandOptions) {
      rec.commands.push(options.script);
      rec.envs.push(options.env);
      const codes = cmds[options.script];
      const exitCode = codes && codes.length > 0 ? codes.shift()! : 0;
      options.onOutput(`output of ${options.script}\n`);
      return { exitCode, output: `output of ${options.script}\nexit ${exitCode}`, timedOut: false };
    },
    async checkpoint(_cwd, message) {
      rec.checkpoints.push(message);
      return true;
    },
  };
  return { executors, rec };
}

function setup(source: string, script: Script, inputs: Record<string, string> = {}, wrap?: (e: Executors) => Executors) {
  const { workflow, diagnostics } = loadWorkflowSource(source);
  assert.ok(workflow);
  assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  const state: RunState = createRunState({
    id: "r1",
    title: "Test task",
    workflow,
    workflowPath: "/tmp/wf.dot",
    repo: "/tmp/repo",
    repoName: "repo",
    worktree: "/tmp/repo-run-r1",
    branch: "run/r1",
    baseBranch: "main",
    inputs,
  });
  const { executors, rec } = mockExecutors(script, () => state.currentNode ?? "");
  const logs: LogEntry[] = [];
  const runner = new WorkflowRunner(workflow, state, wrap ? wrap(executors) : executors, { onLog: (e) => logs.push(e) });
  return { runner, workflow: workflow!, state, executors, rec, logs };
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout while waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const FEATURE = `
digraph Feature {
  graph [goal="{{ inputs.task }}", max_node_visits=4,
         model_stylesheet="* { model: claude-haiku-4-5; reasoning_effort: low; } .coding { model: claude-sonnet-4-5; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  plan    [label="Plan", shape=tab, prompt="Plan for: {{ goal }}"]
  approve [label="Accept plan?", shape=hexagon]
  subgraph cluster_impl {
    label = "Coding"
    node [thread_id="impl", fidelity="full"]
    implement [label="Implement", prompt="Implement the plan."]
    fix       [label="Fix", prompt="Fix the checks."]
  }
  checks [label="Checks", script="npm test"]
  review [label="Review", prompt="Review", output_schema="routing"]
  start -> plan -> approve
  approve -> implement [label="[A] Accept"]
  approve -> plan      [label="[R] Revise"]
  implement -> checks
  checks -> review [condition="outcome=succeeded"]
  checks -> fix
  fix -> checks
  review -> exit      [condition="outcome=succeeded"]
  review -> implement [label="Changes"]
}`;

describe("WorkflowRunner", () => {
  it("runs the feature workflow with gate, fix loop and review", async () => {
    const { runner, state, rec } = setup(
      FEATURE,
      {
        llm: {
          plan: ["1. Middleware\n2. Tests"],
          review: ['Looks good. {"outcome": "succeeded"}'],
        },
        commands: { "npm test": [1, 0] },
      },
      { task: "Rate limiting" },
    );
    const done = runner.run();

    await waitFor(() => state.status === "waiting");
    assert.equal(state.currentNode, "approve");
    assert.equal(state.pending?.title, "Accept plan?");
    assert.deepEqual(state.pending?.options.map((o) => o.key), ["A", "R"]);
    assert.match(state.pending?.details ?? "", /Middleware/);
    // the plan is an agent's response, so the board shows it as Markdown
    assert.equal(state.pending?.detailsFormat, "markdown");
    runner.answer(state.pending!.id, { value: "[A] Accept", text: "Please use Redis" });

    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      [
        "start:succeeded",
        "plan:succeeded",
        "approve:succeeded",
        "implement:succeeded",
        "checks:failed",
        "fix:succeeded",
        "checks:succeeded",
        "review:succeeded",
        "exit:succeeded",
      ],
    );
    assert.equal(final.goal, "Rate limiting");
    assert.equal(final.context["human.gate.text"], "Please use Redis");
    assert.equal(final.context["human.gate.selected"], "A");
    assert.equal(final.verifyStarted, true);

    // implement and fix share one session (thread impl, fidelity full)
    assert.deepEqual(rec.sessionsOpened, ["plan", "implement", "review"]);
    const planPrompt = rec.prompts.find((p) => p.nodeId === "plan")!;
    assert.match(planPrompt.text, /Plan for: Rate limiting/);
    assert.equal(planPrompt.options.kind, "prompt");
    assert.equal(planPrompt.options.model, "claude-haiku-4-5");
    assert.equal(planPrompt.options.thinking, "low");
    const implementPrompt = rec.prompts.find((p) => p.nodeId === "implement")!;
    assert.equal(implementPrompt.options.model, "claude-sonnet-4-5", "subgraph label becomes class .coding");
    assert.match(implementPrompt.text, /Please use Redis/, "note from the gate ends up in the preamble");
    const fixPrompt = rec.prompts.find((p) => p.nodeId === "fix")!;
    assert.doesNotMatch(fixPrompt.text, /Context from the run so far/, "fidelity=full: no preamble in the thread");
    assert.match(fixPrompt.text, /New since your last stage[\s\S]*checks \(command\): failed – exit 1[\s\S]*output of npm test/);
    const reviewPrompt = rec.prompts.find((p) => p.nodeId === "review")!;
    assert.match(reviewPrompt.text, /## Routing/);
    assert.match(reviewPrompt.text, /Output of checks/);

    assert.deepEqual(rec.commands, ["npm test", "npm test"]);
    assert.ok(rec.checkpoints.some((c) => c.includes("implement")));
    assert.equal(final.stats.tokens, 300);
    assert.equal(rec.sessionsClosed, 3, "all sessions are closed");
  });

  it("goes back to the plan on Revise and stops at the visit limit", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    let finished = false;
    const done = runner.run().finally(() => (finished = true));
    while (!finished) {
      await waitFor(() => finished || state.status === "waiting");
      if (state.pending) runner.answer(state.pending.id, { value: "[R] Revise" });
    }
    const final = await done;
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /graph limit 4/);
    assert.equal(final.visits.plan, 4);
  });

  it("names the last visit's error when a visit limit ends the run", async () => {
    const { runner, state } = setup(
      `digraph Q { start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="implement", max_visits=2]
        start -> implement
        implement -> exit [condition="outcome=succeeded"]
        implement -> implement [condition="outcome=failed"] }`,
      {},
      {},
      (e) => ({
        ...e,
        async openSession() {
          throw new Error("opencode exited (code 1): no session");
        },
      }),
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /Node "implement" visited 2× \(node limit 2\); the run is stuck in a loop/);
    assert.match(final.error ?? "", /opencode exited \(code 1\): no session/);
    assert.equal(state.history.filter((s) => s.nodeId === "implement").length, 2);
    assert.ok(state.history.filter((s) => s.nodeId === "implement").every((s) => s.status === "failed" && s.error?.includes("opencode exited")));
  });

  it("keeps the plain visit limit message when the last visit failed without an error", async () => {
    const { runner } = setup(
      `digraph Q { start [shape=Mdiamond] exit [shape=Msquare]
        check [script="false", max_visits=1]
        start -> check
        check -> exit [condition="outcome=succeeded"]
        check -> check [condition="outcome=failed"] }`,
      { commands: { false: [1] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(final.error, 'Node "check" visited 1× (node limit 1); the run is stuck in a loop');
  });

  it("follows preferred_next_label from the review", async () => {
    const { runner, state } = setup(
      FEATURE,
      // conditions beat preferred_label (Fabro order), hence outcome=failed + label
      { llm: { review: ['{"outcome": "failed", "preferred_next_label": "Changes"}', '{"outcome": "succeeded"}'] } },
      { task: "x" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    runner.answer(state.pending!.id, { value: "[A] Accept" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    const ids = final.history.map((s) => s.nodeId);
    assert.deepEqual(ids.slice(-5), ["review", "implement", "checks", "review", "exit"]);
    assert.equal(final.visits.review, 2);
    assert.equal(final.visits.implement, 2);
  });

  /** A run of the bundled thorough-ticket with mocked agents; `graph`: further graph attributes */
  function thorough(script: Script, graph = "") {
    const path = join(BUNDLED_WORKFLOWS, "thorough-ticket.dot");
    const { workflow, diagnostics } = loadWorkflowSource(readFileSync(path, "utf8").replace("graph [goal=", `graph [${graph}goal=`), path);
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "t1", title: "01: Memory", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/g", branch: "run/t1", baseBranch: "main",
      inputs: { task: "01: Memory", ticket: ".scratch/calc/issues/01-memory.md" },
    });
    const text = (id: string) => String(workflow!.nodes.get(id)!.attrs.script!.text);
    const commands = Object.fromEntries(Object.entries(script.commands ?? {}).map(([id, codes]) => [text(id), codes]));
    const { executors, rec } = mockExecutors({ ...script, commands }, () => state.currentNode ?? "");
    return { runner: new WorkflowRunner(workflow!, state, executors), rec };
  }
  const APPROVE = '{"outcome": "succeeded", "preferred_next_label": "Approve"}';

  it("a stylesheet gives the second review another model", async () => {
    const { runner, rec } = thorough(
      { llm: { review: [APPROVE], second_review: [APPROVE] } },
      'model_stylesheet="* { model: kiro/claude-sonnet-5-5; } #second_review { model: kiro/claude-opus-5-5; }", ',
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    const options = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options;
    assert.equal(options("implement").model, "kiro/claude-sonnet-5-5");
    assert.equal(options("review").model, "kiro/claude-sonnet-5-5");
    assert.equal(options("second_review").model, "kiro/claude-opus-5-5");
    assert.equal(options("implement").thinking, "high");
    assert.equal(final.history.find((s) => s.nodeId === "second_review")?.model, "kiro/claude-opus-5-5");
  });

  describe("the model a stage really used", () => {
    const TWO = `digraph M {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", thread_id="t", fidelity="full"]
      b [prompt="b", thread_id="t", fidelity="full"]
      start -> a -> b -> exit
    }`;
    const ONE = `digraph M {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", model="named"]
      start -> a -> exit
    }`;

    it("records the session's model for a default, a named model and a change in a thread", async () => {
      const fallback = setup(TWO, { sessionModel: (id) => (id === "a" || id === "b" ? "prov/default" : undefined) });
      const plain = await fallback.runner.run();
      assert.equal(plain.status, "succeeded", plain.error);
      assert.deepEqual(plain.history.filter((s) => s.type === "agent").map((s) => s.model), ["prov/default", "prov/default"]);
      assert.equal(plain.model, "prov/default");
      assert.ok(fallback.logs.some((l) => l.text.startsWith("▶ a (agent · prov/default")), "the log names the model at the start of the stage");
      assert.equal(fallback.rec.prompts[0]!.options.model, undefined, "no model in the workflow: the agent chooses");

      const named = setup(ONE, { sessionModel: () => "prov/actual" });
      const actual = await named.runner.run();
      assert.equal(actual.history.find((s) => s.nodeId === "a")?.model, "prov/actual", "the session's model wins over the workflow's name");
      assert.equal(actual.model, "prov/actual");
      assert.equal(named.rec.prompts[0]!.options.model, "named", "the workflow still names the requested model");

      const changing = setup(TWO, { sessionModel: (id) => (id === "a" ? "prov/one" : id === "b" ? "prov/two" : undefined) });
      const changed = await changing.runner.run();
      assert.equal(changed.status, "succeeded", changed.error);
      const stages = changed.history.filter((s) => s.type === "agent");
      assert.deepEqual(stages.map((s) => s.model), ["prov/one", "prov/two"], "each stage keeps its own model in the same session");
      assert.equal(changed.model, "prov/two", "the run shows the latest model");
      assert.equal(changing.rec.sessionsOpened.length, 1, "one continued thread session");
      assert.ok(changing.logs.some((l) => l.text.startsWith("▶ b (agent · prov/two")), "the next stage's log names its model");
    });

    it("an agent that does not tell its model works as before and shows nothing, or the workflow's model", async () => {
      const silent = setup(TWO, {});
      const final = await silent.runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(final.history.filter((s) => s.type === "agent").map((s) => s.model), [undefined, undefined]);
      assert.equal(final.model, undefined);
      assert.ok(silent.logs.some((l) => l.text.startsWith("▶ a (agent · thread t)")));
      assert.ok(!silent.logs.some((l) => /▶ [ab] \([^)]*prov\//.test(l.text)));

      const named = setup(ONE, {});
      const fallback = await named.runner.run();
      assert.equal(fallback.history.find((s) => s.nodeId === "a")?.model, "named", "workflow model recorded as before");
      assert.equal(fallback.model, "named");
    });

    it("does not turn a recorded default into a fixed model on resume, return or retry", async () => {
      const source = `digraph M {
        graph [max_node_visits=5]
        start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a"]
        start -> a -> exit
      }`;
      const { workflow, diagnostics } = loadWorkflowSource(source);
      assert.ok(workflow);
      assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
      const newState = (extra: Partial<RunState>) => ({
        ...createRunState({
          id: "m1", title: "Model", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/m", branch: "run/m1", baseBranch: "main", inputs: {},
        }),
        ...extra,
      });

      const resumedState = newState({ status: "interrupted", currentNode: "a", model: "prov/recorded" });
      const resumedScript: Script = { sessionModel: () => "prov/chosen-again" };
      const resumed = mockExecutors(resumedScript, () => resumedState.currentNode ?? "");
      const resumedFinal = await new WorkflowRunner(workflow!, resumedState, resumed.executors).run();
      assert.equal(resumedFinal.status, "succeeded", resumedFinal.error);
      assert.equal(resumedFinal.history.findLast((s) => s.nodeId === "a")?.model, "prov/chosen-again");
      assert.equal(resumedFinal.model, "prov/chosen-again");
      assert.deepEqual([resumed.rec.prompts[0]!.options.model, resumed.rec.prompts[0]!.options.provider], [undefined, undefined], "resume passes no recorded model");

      const script: Script = { sessionModel: () => "prov/first" };
      const returned = setup(source, script);
      assert.equal((await returned.runner.run()).status, "succeeded");
      script.sessionModel = () => "prov/second";
      const again = new WorkflowRunner(returned.workflow, returned.state, returned.executors, { returnNotes: "notes" });
      const returnedFinal = await again.run();
      assert.equal(returnedFinal.status, "succeeded", returnedFinal.error);
      assert.equal(returnedFinal.history.findLast((s) => s.nodeId === "a")?.model, "prov/second");
      assert.equal(returnedFinal.model, "prov/second");
      assert.equal(returned.rec.prompts.at(-1)!.options.model, undefined, "return passes no recorded model");

      const retrySource = `digraph M {
        graph [max_node_visits=5]
        start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a", max_retries=1]
        start -> a -> exit
      }`;
      const retry = setup(retrySource, {
        failures: { a: 1 },
        sessionModel: (_id, sessionCount) => (sessionCount === 1 ? "prov/first-try" : "prov/second-try"),
      });
      const retried = await retry.runner.run();
      assert.equal(retried.status, "succeeded", retried.error);
      assert.equal(retried.history.findLast((s) => s.nodeId === "a")?.model, "prov/second-try");
      assert.equal(retried.model, "prov/second-try");
      assert.ok(retry.rec.prompts.every((p) => p.options.model === undefined && p.options.provider === undefined), "retry passes no recorded model");
    });
  });

  it("runs the bundled thorough-ticket: one session to build, a fresh one for each review", async () => {
    const changes = 'Memory is still missing.\n{"outcome": "succeeded", "preferred_next_label": "Changes", "context_updates": {"review_notes": "add MR"}}';
    // longer than the hand-over: its end, with the notes, must get through
    const breaks = `${"Looked at everything. ".repeat(400)}\n{"outcome": "succeeded", "preferred_next_label": "Changes", "context_updates": {"second_review_notes": "crashes on an empty MR"}}`;
    const { runner, rec } = thorough({ llm: { review: [changes, APPROVE], second_review: [breaks, APPROVE] }, commands: { checks: [0, 1, 0] } });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      [
        "start:succeeded", "implement:succeeded", "checks:succeeded", "review:succeeded", "second_review:succeeded",
        "implement:succeeded", "checks:failed", "fix:succeeded", "checks:succeeded", "review:succeeded", "second_review:succeeded",
        "resolve:succeeded", "exit:succeeded",
      ],
    );
    assert.equal(final.context.review_notes, "add MR");
    // implement and fix share the thread "impl" (one session), each review opens its own
    assert.deepEqual(rec.sessionsOpened, ["implement", "review", "second_review", "review", "second_review"]);
    const prompts = (id: string) => rec.prompts.filter((p) => p.nodeId === id);
    assert.equal(prompts("implement")[1]!.options, prompts("implement")[0]!.options, "second pass in the same session");
    assert.notEqual(prompts("review")[1]!.options, prompts("review")[0]!.options);
    assert.match(prompts("implement")[0]!.text, /Implement the ticket[\s\S]*01-memory\.md/, "@prompts file loaded, {{ inputs.ticket }} replaced");
    assert.match(prompts("review")[0]!.text, /Context from the run so far[\s\S]*Last response from implement/, "a review gets the preamble");
    assert.match(prompts("review")[0]!.text, /## Routing/);
    // what the review found and the failed check reach the running session via the delta block
    assert.match(prompts("implement")[1]!.text, /New since your last stage[\s\S]*review \(agent\): succeeded[\s\S]*Response from review:[\s\S]*add MR[\s\S]*Response from second_review:[\s\S]*crashes on an empty MR/);
    assert.ok(prompts("implement")[1]!.text.length < 12_000, "the long answer is cut in the middle");
    assert.match(prompts("fix")[0]!.text, /New since your last stage[\s\S]*checks \(command\): failed/);
    // commands and sessions know run and base branch under AGENT_FAB_* only
    const env = { AGENT_FAB_RUN_ID: "t1", AGENT_FAB_TITLE: "01: Memory", AGENT_FAB_BRANCH: "run/t1", AGENT_FAB_BASE_BRANCH: "main" };
    assert.deepEqual(rec.envs[0], env);
    assert.deepEqual(prompts("review")[0]!.options.env, env);
  });

  it("phase=plan keeps checks before the implementation in Working; a node's effort wins over the stylesheet", async () => {
    const columns = new Map<string, Set<string>>();
    const { workflow, diagnostics } = loadWorkflowSource(`digraph P {
      graph [goal="x", model_stylesheet="* { model: a/b; reasoning_effort: low; }"]
      start [shape=Mdiamond] exit [shape=Msquare]
      preflight [script="lint", phase=plan]
      fix_lints [prompt="fix"]
      implement [prompt="implement", reasoning_effort=xhigh]
      verify [script="verify"]
      fixup [prompt="fixup"]
      start -> preflight
      preflight -> implement [condition="outcome=succeeded"]
      preflight -> fix_lints -> preflight
      implement -> verify
      verify -> exit [condition="outcome=succeeded"]
      verify -> fixup -> verify
    }`);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
    const state = createRunState({
      id: "p1", title: "x", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/p", branch: "run/p1", baseBranch: "main", inputs: { task: "x" },
    });
    const { executors, rec } = mockExecutors({ commands: { lint: [1, 0], verify: [1, 0] } }, () => state.currentNode ?? "");
    const final = await new WorkflowRunner(workflow!, state, executors, {
      onChange: (s) => {
        if (s.currentNode && s.status === "running") {
          if (!columns.has(s.currentNode)) columns.set(s.currentNode, new Set());
          columns.get(s.currentNode)!.add(columnFor(s));
        }
      },
    }).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "preflight", "fix_lints", "preflight", "implement", "verify", "fixup", "verify", "exit"]);
    for (const id of ["preflight", "fix_lints", "implement"]) assert.deepEqual([...(columns.get(id) ?? [])], ["working"], `${id} runs in Working`);
    for (const id of ["verify", "fixup"]) assert.deepEqual([...(columns.get(id) ?? [])], ["verify"], `${id} runs in Verify`);
    const thinking = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options.thinking;
    assert.equal(thinking("implement"), "xhigh");
    assert.equal(thinking("fixup"), "low");
  });

  describe("versions with a time budget", () => {
    const MIN = 60_000;
    /** Mock with a clock: every LLM response costs `cost` minutes; checkpoint creates a new commit */
    function versionsSetup(
      answers: Record<string, string[]>,
      commands: number[],
      cost: Record<string, number>,
      source?: string,
      hook?: (nodeId: string, state: RunState, runner: WorkflowRunner) => void,
    ) {
      const wfPath = join(BUNDLED_WORKFLOWS, "versions-ticket.dot");
      const { workflow, diagnostics } = loadWorkflowSource(source ?? readFileSync(wfPath, "utf8").replace('budget="60m"', 'budget="20m"'), wfPath);
      assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
      let clock = 1_000_000;
      const state = createRunState({
        id: "v1x", title: "Calculator", workflow: workflow!, workflowPath: wfPath, repo: "", repoName: "", worktree: "/tmp/v", branch: "run/v1x", baseBranch: "main",
        inputs: { task: "Calculator", ticket: "t.md" },
      });
      const { executors, rec } = mockExecutors({ llm: answers }, () => state.currentNode ?? "");
      const checkScript = workflow!.nodes.get("checks")?.attrs.script?.text;
      const codes = [...commands];
      let sha = 0;
      const tags: string[] = [];
      const base = executors.openSession.bind(executors);
      executors.openSession = async (o) => {
        const s = await base(o);
        const prompt = s.prompt.bind(s);
        return { ...s, prompt: async (t: string) => {
          hook?.(state.currentNode ?? "", state, runner);
          const r = await prompt(t);
          clock += (cost[state.currentNode ?? ""] ?? 1) * MIN;
          if (state.currentNode !== "audit") sha++; // next and fix change code
          return r;
        } };
      };
      executors.runCommand = async (o) => {
        rec.commands.push(o.script);
        const exitCode = o.script === checkScript ? (codes.shift() ?? 0) : 0;
        return { exitCode, output: `checks exit ${exitCode}`, timedOut: false };
      };
      executors.checkpoint = async () => true;
      executors.head = async () => `sha${String(sha).padStart(7, "0")}`;
      executors.tag = async (_cwd, name) => {
        tags.push(name);
        return `sha${String(sha).padStart(7, "0")}`;
      };
      const runner = new WorkflowRunner(workflow!, state, executors, { now: () => clock });
      return { runner, state, rec, tags, advance: (m: number) => (clock += m * MIN) };
    }
    const incomplete = (next: string) => `{"outcome":"succeeded","preferred_next_label":"Next version","context_updates":{"next_version":"${next}"}}`;

    it("publishes versions until the budget is used up", async () => {
      const { runner, rec, tags } = versionsSetup(
        { audit: [incomplete("parentheses"), incomplete("percent"), incomplete("x")] },
        [0, 1, 0, 0],
        { next: 5, fix: 3, audit: 2 },
      );
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(
        final.history.map((s) => `${s.nodeId}:${s.status}${/· v\d/.test(s.summary ?? "") ? `(${s.summary})` : ""}`),
        [
          "start:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v1)", "audit:succeeded",
          "next:succeeded", "checks:failed", "fix:succeeded", "checks:succeeded(exit 0 · v2)", "audit:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v3)", "audit:succeeded",
          "exit:succeeded",
        ],
      );
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2", "run/v1x/v3"]);
      assert.deepEqual(final.versions?.map((v) => [v.n, Math.round(v.elapsedMs / MIN)]), [[1, 5], [2, 15], [3, 22]]);
      assert.equal(final.context["internal.budget_exhausted"], true);
      assert.equal(final.history.at(-2)?.route, "condition internal.budget_exhausted || internal.stop_requested");
      // budget and version state are in the prompts
      const nexts = rec.prompts.filter((p) => p.nodeId === "next");
      assert.match(nexts[0]!.text, /Time budget: 20 of 20 min left[\s\S]*No version published yet/);
      assert.match(nexts[1]!.text, /Time budget: 13 of 20 min left[\s\S]*Published versions: v1/);
      assert.match(nexts[1]!.text, /New since your last stage[\s\S]*parentheses/, "audit suggestion reaches next");
      assert.equal(final.activeMs, 24 * MIN, "the audit of the last version still runs");
    });

    it("ends once the ticket is done without using up the budget", async () => {
      const done = '{"outcome":"succeeded","preferred_next_label":"Ticket done","context_updates":{"next_version":""}}';
      const { runner, tags } = versionsSetup({ audit: [incomplete("more"), done] }, [0, 0], { next: 2, audit: 1 });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.history.at(-2)?.nodeId, "resolve");
    });

    it("soft stop: finish the current version, then end", async () => {
      // stop while the second version is being built
      const { runner, tags } = versionsSetup({ audit: [incomplete("a"), incomplete("b")] }, [0, 0, 0], { next: 1, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1) r.requestStop();
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.context["internal.stop_requested"], true);
    });

    it("does not tag if nothing changed since the last version", async () => {
      const source = `digraph V { graph [budget="10m"] start [shape=Mdiamond] exit [shape=Msquare]
        a [script="true", version=true]
        b [script="true", version=true]
        start -> a -> b -> exit }`;
      const { runner, tags } = versionsSetup({}, [], {}, source.replace(/checks/g, "a"));
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1"]);
      assert.equal(final.versions?.length, 1);
    });

    it("changes the budget while running", async () => {
      const answers = { audit: Array.from({ length: 8 }, (_, i) => incomplete(`n${i}`)) };
      const { runner } = versionsSetup(answers, Array(10).fill(0), { next: 6, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1 && s.budgetMs === 20 * MIN) r.setBudget(40 * MIN);
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.ok((final.versions?.length ?? 0) >= 5, `more versions with a larger budget (${final.versions?.length})`);
    });
  });

  describe("resuming after interruption", () => {
    /** Let a run reach a node, cancel it and mark it as interrupted */
    async function interruptAt(source: string, script: Script, nodeId: string, inputs: Record<string, string> = {}) {
      const { runner, state, rec } = setup(source, script, inputs);
      const done = runner.run();
      await waitFor(() => state.currentNode === nodeId && (state.status === "waiting" || state.history.at(-1)?.status === "running"));
      await runner.cancel();
      await done;
      state.status = "interrupted"; // this is how the RunManager saves on quit
      return { state, rec };
    }

    it("asks an open human gate again and does not count the visit twice", async () => {
      const { state } = await interruptAt(FEATURE, { llm: { review: ['{"outcome": "succeeded"}'] } }, "approve", { task: "x" });
      assert.equal(state.visits.approve, 1);
      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "");
      const runner = new WorkflowRunner(workflow!, state, executors);
      assert.equal(runner.resuming, true);
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      assert.equal(state.visits.approve, 1, "the interrupted visit is repeated, not counted");
      assert.equal(state.resumes, 1);
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      const final = await done;
      assert.equal(final.status, "succeeded", final.error);
      const approves = final.history.filter((s) => s.nodeId === "approve").map((s) => s.status);
      assert.deepEqual(approves, ["cancelled", "succeeded"]);
      assert.equal(final.finishedAt !== undefined && final.error === undefined, true);
    });

    it("reopens the saved thread session and sends only the delta", async () => {
      // interrupt in "fix" (thread impl) after implement opened the session
      // fix hangs so we interrupt in the middle of the thread stage
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      assert.ok(state.threads?.impl, "thread info saved");
      state.threads!.impl!.resume = "/tmp/impl.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: true });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      const resumedPrompt = rec.prompts[0]!;
      assert.equal(resumedPrompt.options.resume, "/tmp/impl.jsonl");
      assert.doesNotMatch(resumedPrompt.text, /Context from the run so far/, "resumed session: no preamble");
      assert.match(resumedPrompt.text, /New since your last stage[\s\S]*checks \(command\): failed/);
    });

    it("loads a thread saved with only sessionFile and starts a new session with the summary", async () => {
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      // a run file written by 0.6.1 has only sessionFile: unknown now, so it still loads
      state.threads!.impl = { sessionFile: "/tmp/old.jsonl", lastIndex: state.threads!.impl!.lastIndex } as unknown as NonNullable<RunState["threads"]>[string];

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: true });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      assert.equal(rec.prompts[0]!.options.resume, undefined, "old sessionFile is not used as a resume token");
      assert.match(rec.prompts[0]!.text, /Context from the run so far[\s\S]*Stages so far/);
      assert.ok(final.threads?.impl?.resume?.startsWith("/tmp/sessions/"));
      assert.equal((final.threads?.impl as Record<string, unknown> | undefined)?.sessionFile, undefined);
    });

    it("starts fresh with a detailed preamble without a saved session", async () => {
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      state.threads!.impl!.resume = "/does/not/exist.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: false });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      assert.match(rec.prompts[0]!.text, /Context from the run so far[\s\S]*Stages so far/);
    });

    it("hands over both reviews again after two interruptions, with the session resumed, lost or never saved", async () => {
      const source = `digraph R { graph [goal="x"] start [shape=Mdiamond] exit [shape=Msquare]
        build  [prompt="build", thread_id="impl", fidelity="full"]
        first  [prompt="first"]
        second [prompt="second"]
        rework [prompt="rework", thread_id="impl", fidelity="full"]
        start -> build -> first -> second -> rework -> exit }`;
      const llm = { first: ["criterion 2 open"], second: ["leaks a handle"] };
      for (const session of ["resumed", "lost", "none"]) {
        const { runner, state, rec } = setup(source, { llm, hang: ["rework"] });
        const next = (hang: string[]) => {
          const mock = mockExecutors({ hang }, () => state.currentNode ?? "", { resumable: session === "resumed" });
          return { runner: new WorkflowRunner(loadWorkflowSource(source).workflow!, state, mock.executors), rec: mock.rec };
        };
        const interrupt = async (run: { runner: WorkflowRunner; rec: Recorder }) => {
          const done = run.runner.run();
          await waitFor(() => run.rec.prompts.at(-1)?.nodeId === "rework");
          await run.runner.cancel();
          await done;
          state.status = "interrupted";
          if (session === "none") delete state.threads!.impl!.resume;
        };
        await interrupt({ runner, rec });
        await interrupt(next(["rework"]));
        const last = next([]);
        assert.equal((await last.runner.run()).status, "succeeded", state.error);
        assert.match(last.rec.prompts[0]!.text, /criterion 2 open[\s\S]*leaks a handle/, session);
      }
    });

    it("keeps counting tokens and costs where the run stopped, with its thread session resumed or lost", async () => {
      for (const resumable of [true, false]) {
        // implement used 100 in the thread impl before the interruption in fix
        const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
        const done = runner.run();
        await waitFor(() => state.status === "waiting");
        runner.answer(state.pending!.id, { value: "[A] Accept" });
        await waitFor(() => state.currentNode === "fix");
        await runner.cancel();
        await done;
        state.status = "interrupted";
        const before = state.stats.tokens;
        const thread = state.threads!.impl!.stats!.tokens;
        assert.ok(before > thread && thread > 0, "another session (plan) and the thread had used some");

        // what the new runner knows is what the run file kept
        const loaded = JSON.parse(JSON.stringify(state)) as RunState;
        const { workflow } = loadWorkflowSource(FEATURE);
        const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => loaded.currentNode ?? "", { resumable });
        const final = await new WorkflowRunner(workflow!, loaded, executors).run();
        assert.equal(final.status, "succeeded", final.error);
        assert.equal(rec.prompts[0]!.options.used?.tokens, thread, "the session learns what it had used");
        // a session reports its own total: the resumed one its 100 again, a new one 100 more
        const others = new Set(rec.prompts.slice(1).map((p) => p.options.nodeId)).size;
        assert.equal(final.stats.tokens, before + (resumable ? 0 : 100) + others * 100);
        assert.equal(final.stats.cost.toFixed(2), (final.stats.tokens / 10_000).toFixed(2));
      }
    });

    it("fails if the node no longer exists in the workflow", async () => {
      const { state } = await interruptAt(FEATURE, {}, "approve", { task: "x" });
      const changed = FEATURE.replace(/approve/g, "signoff");
      const { workflow } = loadWorkflowSource(changed);
      const { executors } = mockExecutors({}, () => "");
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "failed");
      assert.match(final.error ?? "", /node "approve" no longer exists in the workflow/);
    });
  });

  it("hands the node's and the graph's attributes to the backend and logs its settings", async () => {
    const seen: string[] = [];
    const { runner, logs } = setup(
      `digraph X { graph [team="blue"] start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a", flavor="mild"]
        start -> a -> exit }`,
      {},
      {},
      (e) => ({
        ...e,
        async openSession(options) {
          seen.push(`${str(options.attrs!.node, "flavor")}/${str(options.attrs!.graph, "team")}`);
          return { ...(await e.openSession(options)), settings: "no MCP" };
        },
      }),
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(seen, ["mild/blue"]);
    assert.ok(logs.some((e) => e.text === "▶ a (agent · no MCP)"), logs.map((e) => e.text).join("\n"));
  });

  it("hands the agent attribute to the executors and records it on the run", async () => {
    const { runner, rec, state, logs } = setup(
      `digraph A { start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a"] b [prompt="b", agent=opencode]
        start -> a -> b -> exit }`,
      {},
      {},
      (e) => ({ ...e, defaultAgent: "pi" }),
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(rec.prompts.map((p) => p.options.agent), ["pi", "opencode"], "the default when a node names none");
    assert.equal(state.agent, "opencode");
    const starts = logs.filter((e) => e.text.startsWith("▶")).map((e) => e.text);
    assert.deepEqual(starts, ["▶ a (agent)", "▶ b (agent · opencode)"], "the default agent is not named");
  });

  it("names the agent that asks in its question", async () => {
    const { runner, state } = setup(
      `digraph Q { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a", agent=opencode] start -> a -> exit }`,
      {},
      {},
      (e) => ({
        ...e,
        async openSession(options) {
          const session = await e.openSession(options);
          return { ...session, prompt: async (text: string) => (await options.onUiRequest({ id: "u", method: "confirm", title: "Allow?" }), session.prompt(text)) };
        },
      }),
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    assert.equal(state.pending?.kind, "extension");
    assert.equal(state.pending?.agent, "opencode");
    runner.answer(state.pending!.id, { value: "yes" });
    assert.equal((await done).status, "succeeded");
  });


  it("asks again for missing routing JSON and fails after output_retries", async () => {
    const { runner, rec } = setup(
      `digraph R { start [shape=Mdiamond] exit [shape=Msquare]
        judge [prompt="judge", output_schema="routing", output_retries=1]
        start -> judge
        judge -> exit [condition="outcome=succeeded"] }`,
      { llm: { judge: ['{"outcome": "succeeded", "context_updates": {"a" 1}}', "still not"] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(rec.prompts.length, 2);
    assert.match(rec.prompts[1]!.text, /no valid routing JSON \(Expected ':'/, "says what is wrong");
  });

  it("stops the run on a failed model call instead of looping through the fix edge", async () => {
    // The shape of ImplementTicket: failed checks route to fix, fix routes back unconditionally
    const { runner, state, rec } = setup(
      `digraph T { graph [max_node_visits=4] start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="implement"] fix [prompt="fix"] checks [script="check"]
        start -> implement -> checks
        checks -> exit [condition="outcome=succeeded"]
        checks -> fix
        fix -> checks }`,
      { modelError: ["implement"], commands: { check: [1, 1, 1, 1] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(final.modelError, true, "the run state records that a model error caused the failure");
    assert.match(final.error ?? "", /403 Forbidden/);
    assert.match(final.error ?? "", /resume with r/i);
    assert.deepEqual(rec.commands, [], "checks must not run after the model call failed");
    assert.equal(state.history.at(-1)?.nodeId, "implement");
    assert.equal(state.history.at(-1)?.status, "failed");
  });

  it("resumes a model error in a review after a successful implement, keeping the thread and the visits", async () => {
    const source = `digraph R { graph [goal="x"] start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="implement", thread_id="impl", fidelity="full"]
      review    [prompt="review", thread_id="impl", fidelity="full"]
      start -> implement -> review -> exit }`;
    const first = setup(source, { modelError: ["review"] });
    const failed = await first.runner.run();
    assert.equal(failed.status, "failed");
    assert.equal(failed.modelError, true);
    assert.equal(failed.currentNode, "review");
    assert.match(failed.error ?? "", /403 Forbidden/);
    assert.match(failed.error ?? "", /resume with r/i);
    assert.equal(failed.visits.implement, 1);
    assert.equal(failed.visits.review, 1);
    assert.deepEqual(failed.history.filter((s) => s.nodeId === "review").map((s) => s.status), ["failed"]);
    const savedResume = failed.threads?.impl?.resume;
    assert.ok(savedResume, "the thread session was saved");

    const { workflow } = loadWorkflowSource(source);
    const { executors, rec } = mockExecutors({ llm: { review: ["looks good"] } }, () => failed.currentNode ?? "", { resumable: true });
    const resumed = new WorkflowRunner(workflow!, failed, executors);
    assert.equal(resumed.resuming, true, "a failed model error resumes");
    const final = await resumed.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.modelError, undefined);
    assert.equal(final.error, undefined);
    assert.equal(rec.prompts.length, 1, "only the failed review runs again");
    assert.equal(rec.prompts[0]!.nodeId, "review");
    assert.equal(rec.prompts[0]!.options.resume, savedResume, "its thread session continues");
    assert.doesNotMatch(rec.prompts[0]!.text, /Context from the run so far/, "resumed session: no preamble");
    assert.match(rec.prompts[0]!.text, /New since your last stage[\s\S]*review \(agent\): failed/);
    assert.equal(final.history.filter((s) => s.nodeId === "implement").length, 1, "implement ran once");
    assert.deepEqual(final.history.filter((s) => s.nodeId === "review").map((s) => `${s.status}:${s.visit}`), ["failed:1", "succeeded:1"]);
    assert.equal(final.visits.review, 1, "the failed visit does not count twice");
    assert.equal(final.resumes, 1);
  });

  it("keeps what happened before the thread on every resume, after three model errors in a row", async () => {
    const source = `digraph T { start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="implement", thread_id="impl", fidelity="full"]
      checks [script="check"]
      fix [prompt="fix", thread_id="impl", fidelity="full"]
      start -> implement -> checks
      checks -> exit [condition="outcome=succeeded"]
      checks -> fix
      fix -> checks }`;
    const workflow = loadWorkflowSource(source).workflow!;
    const first = setup(source, { modelErrors: { fix: 1 }, commands: { check: [1, 0] } });
    const state = await first.runner.run();
    assert.equal(state.status, "failed");
    assert.equal(state.modelError, true);
    assert.deepEqual(state.history.map((s) => `${s.nodeId}:${s.status}`), [
      "start:succeeded",
      "implement:succeeded",
      "checks:failed",
      "fix:failed",
    ]);
    const prompts = [first.rec.prompts.find((p) => p.nodeId === "fix")!];
    for (const script of [
      { modelErrors: { fix: 1 } },
      { modelErrors: { fix: 1 } },
      { commands: { check: [0] } },
    ]) {
      const { executors, rec } = mockExecutors(script, () => state.currentNode ?? "", { resumable: true });
      const runner = new WorkflowRunner(workflow, state, executors);
      assert.equal(runner.resuming, true);
      const final = await runner.run();
      const prompt = rec.prompts.find((p) => p.nodeId === "fix");
      if (prompt) prompts.push(prompt);
      if (final.status === "succeeded") break;
      assert.equal(final.status, "failed");
      assert.equal(final.modelError, true);
    }
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(state.resumes, 3, "fix ran four times, three after resumes");
    assert.equal(prompts.length, 4);
    for (const prompt of prompts.slice(1)) {
      assert.match(prompt.text, /New since your last stage/, "every retry continues the thread");
      assert.match(prompt.text, /checks \(command\): failed/, "with the red checks in the delta");
      assert.match(prompt.text, /Output of checks[\s\S]*output of check/, "and their output");
    }
  });

  it("does not treat a failure for another reason as resumable", async () => {
    const { runner, state } = setup(
      `digraph T { start [shape=Mdiamond] exit [shape=Msquare]
        work [prompt="work", output_schema="routing", output_retries=0]
        start -> work
        work -> exit [condition="outcome=succeeded"] }`,
      { llm: { work: ["no routing JSON"] } },
    );
    const failed = await runner.run();
    assert.equal(failed.status, "failed");
    assert.equal(failed.modelError, undefined);
    assert.equal(failed.currentNode, "work");
    const { workflow } = loadWorkflowSource(`digraph T { start [shape=Mdiamond] exit [shape=Msquare]
      work [prompt="work", output_schema="routing", output_retries=0]
      start -> work
      work -> exit [condition="outcome=succeeded"] }`);
    const { executors } = mockExecutors({}, () => state.currentNode ?? "");
    assert.equal(new WorkflowRunner(workflow!, failed, executors).resuming, false);
  });

  // the runner's timers do not keep the process alive; in these tests nothing else does
  let alive: NodeJS.Timeout;
  before(() => (alive = setInterval(() => {}, 1000)));
  after(() => clearInterval(alive));

  const LIMITED = `digraph L { start [shape=Mdiamond] exit [shape=Msquare]
        work [prompt="work", timeout="60ms", thread_id="t", fidelity="full"]
        after [prompt="after", thread_id="t", fidelity="full"]
        start -> work
        work -> exit [condition="outcome=succeeded"]
        work -> after
        after -> exit }`;

  it("cancels an agent stage at its timeout, keeps its work and goes on in the same session", async () => {
    const { runner, rec, logs } = setup(LIMITED, { hang: ["work"] });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => `${s.nodeId}:${s.status}`), ["start:succeeded", "work:failed", "after:succeeded", "exit:succeeded"]);
    assert.equal(final.history[1]!.summary, "Timeout");
    assert.ok(rec.checkpoints.some((m) => m.includes("work #1")), "what the agent did so far is committed");
    assert.deepEqual(rec.sessionsOpened, ["work"], "the thread's session goes on");
    assert.ok(logs.some((l) => /work: timeout after 60ms/.test(l.text)));
  });

  it("goes on without an agent that does not stop at its timeout, in a new session", async () => {
    const { workflow } = loadWorkflowSource(LIMITED);
    const state = createRunState({ id: "r1", title: "T", workflow: workflow!, workflowPath: "/w.dot", repo: "/r", repoName: "r", worktree: "/r-1", branch: "run/r1", baseBranch: "main", inputs: {} });
    const { executors, rec } = mockExecutors({}, () => state.currentNode ?? "");
    const stuck: Executors = {
      ...executors,
      async openSession(o) {
        const session = await executors.openSession(o);
        return o.nodeId === "work" ? { ...session, prompt: () => new Promise(() => {}), close: () => new Promise(() => {}) } : session;
      },
    };
    const final = await new WorkflowRunner(workflow!, state, stuck, { abortGraceMs: 20 }).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(rec.sessionsOpened, ["work", "after"]);
  });

  it("does not count the time a question of the agent waits for the person", async () => {
    const { runner, state } = setup(LIMITED, {}, {}, (e) => ({
      ...e,
      async openSession(o) {
        const session = await e.openSession(o);
        return {
          ...session,
          async prompt(text) {
            if (state.currentNode === "work") await o.onUiRequest({ id: "q", method: "confirm", title: "May I?" });
            return session.prompt(text);
          },
        };
      },
    }));
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    await new Promise((r) => setTimeout(r, 200));
    runner.answer(state.pending!.id, { value: "yes" });
    const final = await done;
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "work", "exit"]);
  });

  it("a timeout while the routing JSON is corrected is a timeout, not a cancelled run", async () => {
    const { runner } = setup(
      `digraph R { start [shape=Mdiamond] exit [shape=Msquare]
        judge [prompt="judge", output_schema="routing", timeout="60ms"]
        start -> judge
        judge -> exit [condition="outcome=failed && !preferred_label"]
        judge -> exit [label="Go"] }`,
      {},
      {},
      (e) => ({
        ...e,
        async openSession(o) {
          const session = await e.openSession(o);
          let n = 0;
          let release: (() => void) | undefined;
          return {
            ...session,
            async prompt() {
              if (++n === 1) return { text: "no json", aborted: false };
              await new Promise<void>((r) => (release = r));
              return { text: "", aborted: true };
            },
            async abort() {
              release?.();
            },
          };
        },
      }),
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.history[1]!.summary, "Timeout");
  });

  it("evaluates conditional nodes with the outcome of the previous stage", async () => {
    const { runner } = setup(
      `digraph C { start [shape=Mdiamond] exit [shape=Msquare]
        test [script="make test"]
        gate [shape=diamond]
        fix [prompt="fix"]
        start -> test -> gate
        gate -> exit [condition="outcome=succeeded"]
        gate -> fix  [condition="outcome=failed"]
        fix -> test }`,
      { commands: { "make test": [2, 0] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "test", "gate", "fix", "test", "gate", "exit"]);
  });

  it("uses freeform edges and inputs in the script", async () => {
    const { runner, state, rec } = setup(
      `digraph F { start [shape=Mdiamond] exit [shape=Msquare]
        ask [shape=hexagon, label="What should I do?"]
        doit [script="echo {{ inputs.name }}"]
        start -> ask
        ask -> doit [freeform=true]
        doit -> exit }`,
      {},
      { name: "it's me" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    assert.equal(state.pending?.freeform, true);
    assert.equal(state.pending?.options.length, 0);
    runner.answer(state.pending!.id, { text: "Do it like this" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.context["human.gate.text"], "Do it like this");
    assert.deepEqual(rec.commands, [`echo 'it'\\''s me'`]);
  });

  it("stops cleanly on cancel", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    await runner.cancel();
    const final = await done;
    assert.equal(final.status, "cancelled");
    assert.equal(final.pending, undefined);
    assert.equal(final.history.at(-1)?.status, "cancelled");
  });

  it("cancels a stage during refreshModel and closes the session", async () => {
    const { workflow } = loadWorkflowSource(`digraph C {
      start [shape=Mdiamond] exit [shape=Msquare]
      work [prompt="work"]
      start -> work -> exit
    }`);
    const state = createRunState({
      id: "c1", title: "t", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "", branch: "", baseBranch: "", inputs: {},
    });
    let markRefreshing = () => {};
    const refreshing = new Promise<void>((resolve) => (markRefreshing = resolve));
    let releaseRefresh = () => {};
    const refreshDone = new Promise<void>((resolve) => (releaseRefresh = resolve));
    let closed = 0;
    let prompted = false;
    const runner = new WorkflowRunner(workflow!, state, {
      async openSession() {
        return {
          model: "prov/a",
          async refreshModel() {
            markRefreshing();
            await refreshDone;
          },
          async prompt() {
            prompted = true;
            return { text: "done", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {
            closed++;
          },
        };
      },
      async runCommand() {
        return { exitCode: 0, output: "", timedOut: false };
      },
    });
    const done = runner.run();
    await refreshing;
    await runner.cancel();
    releaseRefresh();
    const final = await done;
    assert.equal(prompted, false, "the cancelled stage does not prompt");
    assert.equal(final.status, "cancelled");
    assert.equal(final.history.at(-1)?.nodeId, "work");
    assert.equal(final.history.at(-1)?.status, "cancelled");
    assert.equal(closed, 1, "the opened session is closed");
  });

  it("retries nodes on execution errors up to max_retries", async () => {
    const { workflow } = loadWorkflowSource(`digraph E { start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="x", max_retries=1]
      start -> a -> exit
      a -> exit [condition="outcome=failed"] }`);
    const state = createRunState({
      id: "e", title: "t", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "", branch: "", baseBranch: "", inputs: {},
    });
    let opened = 0;
    const runner = new WorkflowRunner(workflow!, state, {
      async openSession() {
        opened++;
        throw new Error("pi not found");
      },
      async runCommand() {
        return { exitCode: 0, output: "", timedOut: false };
      },
    });
    const final = await runner.run();
    assert.equal(opened, 2);
    assert.equal(final.status, "succeeded", "the outcome=failed edge leads to exit");
    assert.equal(final.history[1]?.status, "failed");
    assert.match(final.history[1]?.error ?? "", /pi not found/);
  });
});

describe("routing on failed command nodes", () => {
  const WF = `digraph R {
    graph [goal="g"]
    start [shape=Mdiamond] exit [shape=Msquare]
    ci  [script="ci", output_schema="routing"]
    fix [prompt="fix"]
    start -> ci
    ci -> exit [condition="outcome=succeeded"]
    ci -> fix  [condition="preferred_label=ci_red"]
    fix -> ci
  }`;

  /** outputs: per run of the command, exit code and output */
  function routingSetup(outputs: { exitCode: number; output: string }[]) {
    const { workflow, diagnostics } = loadWorkflowSource(WF);
    assert.ok(workflow);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
    const state: RunState = createRunState({
      id: "r1", title: "t", workflow, workflowPath: "/tmp/wf.dot", repo: "/tmp/repo", repoName: "repo",
      worktree: "/tmp/repo-run-r1", branch: "run/r1", baseBranch: "main", inputs: {},
    });
    const { executors } = mockExecutors({}, () => state.currentNode ?? "");
    const queue = [...outputs];
    executors.runCommand = async () => ({ ...(queue.shift() ?? { exitCode: 0, output: '{"outcome":"succeeded"}' }), timedOut: false });
    return { runner: new WorkflowRunner(workflow, state, executors), state };
  }

  const RED = 'logs\nFAIL: CI red\n{"outcome":"failed","preferred_next_label":"ci_red","context_updates":{"ci_note":"x"}}';
  const GREEN = 'CI green\n{"outcome":"succeeded"}';

  it("a failed command with a label in its routing JSON takes the labelled edge", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: RED }, { exitCode: 0, output: GREEN }]);
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => `${s.nodeId}:${s.status}`), ["start:succeeded", "ci:failed", "fix:succeeded", "ci:succeeded", "exit:succeeded"]);
    assert.equal(final.history[1]!.summary, "CI red");
    assert.equal(final.context.ci_note, "x");
  });

  it("a failed command without routing JSON ends the run instead of reaching the fix stage", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: "FAIL: gh is not logged in" }]);
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "ci"]);
  });

  it("the exit code decides the outcome, not the JSON", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: '{"outcome":"succeeded"}' }]);
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => `${s.nodeId}:${s.status}`), ["start:succeeded", "ci:failed"]);
  });
});
