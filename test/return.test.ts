// Returning a finished run with notes (R, agent-fab return, board_return): the manager and runner
// rules, real git worktrees, a fake agent, sessions, review prompts, versions and the details.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import type { Backlog, Ticket } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import { RunManager } from "../src/board/manager.ts";
import { formatRunLog, formatStage } from "../src/control/board-tools.ts";
import { runDetails } from "../src/control/protocol.ts";
import { remainingOf, WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { Executors, LlmSessionOptions, RunState, RunStats } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { BoardApp } from "../src/tui/app.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { NotesDialog } from "../src/tui/dialogs.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { validateWorkflow } from "../src/workflow/validate.ts";
import { parseDot } from "../src/dot/parse.ts";
import { buildWorkflow } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}", max_node_visits=1]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Implement {{ goal }}", thread_id="impl", fidelity="full"]
  checks [script="sh .board/check.sh"]
  review [prompt="Review the result", output_schema="routing"]
  start -> implement -> checks
  checks -> review [condition="outcome=succeeded"]
  review -> exit [label="Approve"]
}`;

function makeRepo(files: Record<string, string> = {}, workflowSource = WORKFLOW): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-return-")));
  roots.push(root);
  const repo = join(root, "calc");
  for (const [path, text] of Object.entries({ ".board/check.sh": "test -f good.txt\n", ".board/workflows/mini.dot": workflowSource, ...files })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

interface PromptRecord {
  nodeId: string;
  text: string;
  resume: string | undefined;
  options: LlmSessionOptions;
}

interface AgentHooks {
  implement?: (call: number, cwd: string) => void;
  review?: (call: number, text: string) => string;
  sessionFound?: boolean;
  stats?: RunStats;
}

function fakeExecutors(
  rec: { prompts: PromptRecord[]; sessions: { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] },
  hooks: AgentHooks = {},
): (run: RunState) => Executors {
  let n = 0;
  let implementCalls = 0;
  let reviewCalls = 0;
  return (run) => ({
    async openSession(options) {
      const found = hooks.sessionFound !== false;
      const resumed = options.resume !== undefined && found;
      const token = options.resume && found ? options.resume : `/tmp/session-${++n}.jsonl`;
      rec.sessions.push({ nodeId: options.nodeId, resume: options.resume, resumed, token });
      return {
        resume: token,
        resumed,
        async prompt(text) {
          const node = run.currentNode ?? options.nodeId;
          rec.prompts.push({ nodeId: node, text, resume: options.resume, options });
          if (hooks.stats) options.onStats(hooks.stats);
          if (node === "implement") {
            implementCalls++;
            hooks.implement?.(implementCalls, options.cwd);
          }
          if (node === "review") {
            reviewCalls++;
            return { text: hooks.review?.(reviewCalls, text) ?? '{"outcome":"succeeded","preferred_next_label":"Approve"}', aborted: false };
          }
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    runCommand: runShell,
    checkpoint: commitAll,
    head: headCommit,
    tag: tagHead,
  });
}

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("return_to validation", () => {
  const validate = (source: string) => validateWorkflow(buildWorkflow(parseDot(source)));
  const base = (graph: string, nodes = `a [prompt="a"] b [prompt="b"]`) => `digraph T {
    graph [${graph}]
    start [shape=Mdiamond] exit [shape=Msquare]
    ${nodes}
    start -> a -> b -> exit
  }`;

  it("accepts return_to naming an agent stage and rejects any other node", () => {
    assert.deepEqual(validate(base("return_to=b")), []);
    const notAgent = validate(`digraph T {
      graph [return_to=checks]
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a"] checks [script="true"]
      start -> a -> checks -> exit
    }`);
    assert.ok(notAgent.some((d) => d.level === "error" && /return_to "checks" is not an agent stage/.test(d.message)), JSON.stringify(notAgent));
    const missing = validate(base('return_to="nope"'));
    assert.ok(missing.some((d) => d.level === "error" && /return_to "nope" does not exist/.test(d.message)), JSON.stringify(missing));
    const promptNode = validate(`digraph T { graph [return_to=p] start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] p [shape=tab, prompt="p"] start -> a -> p -> exit }`);
    assert.ok(promptNode.some((d) => d.level === "error" && /is not an agent stage/.test(d.message)), JSON.stringify(promptNode));
  });
});

describe("returning a run with notes", () => {
  it("goes back to the first agent stage, continues the session with the notes in full, and runs checks and reviews again", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (call, cwd) => writeFileSync(join(cwd, "good.txt"), `good ${call}\n`) }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(state.history.filter((s) => s.nodeId === "review").length, 1);
    const savedToken = state.threads?.impl?.resume;
    assert.ok(savedToken, "the thread session was saved");
    const before = rec.prompts.length;
    const notes = "Please change the wording\nand add a test for it";
    await manager.returnRun(state.id, notes);
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);

    const note = state.history.find((s) => s.type === "note")!;
    assert.equal(note.nodeId, "return");
    assert.equal(note.notes, notes);
    assert.equal(note.summary, "returned to implement");
    const at = state.history.indexOf(note);
    assert.deepEqual(
      state.history.slice(at + 1).map((s) => `${s.nodeId}:${s.status}`),
      ["implement:succeeded", "checks:succeeded", "review:succeeded", "exit:succeeded"],
    );
    // max_node_visits=1: without resetting the visits this second round could not run
    assert.equal(state.visits.implement, 1);
    assert.equal(state.visits.checks, 1);
    assert.equal(state.visits.review, 1);

    const after = rec.prompts.slice(before);
    const implement = after.find((p) => p.nodeId === "implement")!;
    assert.equal(implement.resume, savedToken, "the agent continues its session");
    assert.match(implement.text, /New since your last stage/);
    assert.ok(implement.text.includes(notes), "the notes are in full");
    assert.match(implement.text, /return \(note\): succeeded – returned to implement/);
    assert.doesNotMatch(implement.text, /Context from the run so far/);

    const review = after.find((p) => p.nodeId === "review")!;
    assert.equal(review.resume, undefined, "the review has a session of its own");
    assert.match(review.text, /Context from the run so far/);
    assert.ok(review.text.includes(notes), "the review sees the notes");
    assert.match(review.text, /The run was returned to implement with these notes from the person:/);
    assert.equal(state.history.filter((s) => s.nodeId === "checks").length, 2, "the checks ran again");
    assert.equal(state.history.filter((s) => s.nodeId === "review").length, 2, "the review ran again");
    await manager.discard(state.id);
  });

  it("gives a new session the notes with the summary when the thread session is gone", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, {
          sessionFound: false,
          implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "good\n"),
      }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    const savedToken = state.threads?.impl?.resume;
    assert.ok(savedToken);
    const before = rec.prompts.length;
    await manager.returnRun(state.id, "lost the session, keep the notes");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const implement = rec.prompts.slice(before).find((p) => p.nodeId === "implement")!;
    assert.equal(implement.resume, savedToken, "it tried the saved session");
    assert.match(implement.text, /Context from the run so far[\s\S]*Stages so far/);
    assert.match(implement.text, /The run was returned to implement with these notes from the person:/);
    assert.ok(implement.text.includes("lost the session, keep the notes"));
    await manager.discard(state.id);
  });

  it("goes on at the agent stage return_to names", async () => {
    const source = `digraph R {
      graph [goal="{{ inputs.task }}", return_to="rework", max_node_visits=1]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement", thread_id="impl", fidelity="full"]
      rework [prompt="Rework", thread_id="impl", fidelity="full"]
      checks [script="sh .board/check.sh"]
      start -> implement -> checks
      checks -> exit [condition="outcome=succeeded"]
      checks -> rework [condition="outcome=failed"]
      rework -> checks
    }`;
    const repo = makeRepo({}, source);
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "good\n") }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "R")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    const before = rec.prompts.length;
    await manager.returnRun(state.id, "rework this please");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const note = state.history.find((s) => s.type === "note")!;
    assert.equal(note.summary, "returned to rework");
    assert.deepEqual(
      state.history.slice(state.history.indexOf(note) + 1).map((s) => s.nodeId),
      ["rework", "checks", "exit"],
    );
    const rework = rec.prompts.slice(before).find((p) => p.nodeId === "rework")!;
    assert.ok(rework.text.includes("rework this please"));
    await manager.discard(state.id);
  });

  it("refuses active, delivered and worktree-gone runs with what to do instead, and empty notes", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "good\n") }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await assert.rejects(manager.returnRun(state.id, "  "), /needs notes/);

    state.status = "running";
    assert.match(manager.returnBlocker(state.id)!, /still active.*steer/);
    await assert.rejects(manager.returnRun(state.id, "notes"), /still active.*steer/);
    state.status = "waiting";
    assert.match(manager.returnBlocker(state.id)!, /still active/);
    state.status = "cancelled";
    assert.match(manager.returnBlocker(state.id)!, /resume it with r instead/);
    state.status = "succeeded";

    state.context.pr_url = "https://github.com/o/r/pull/1";
    assert.match(manager.returnBlocker(state.id)!, /delivered as a pull\/merge request.*make the changes there/);
    await assert.rejects(manager.returnRun(state.id, "notes"), /delivered as a pull\/merge request/);
    delete state.context.pr_url;

    rmSync(state.worktree, { recursive: true, force: true });
    assert.match(manager.returnBlocker(state.id)!, /worktree .* no longer exists.*discard.*start/);
    await assert.rejects(manager.returnRun(state.id, "notes"), /worktree .* no longer exists/);
    await manager.discard(state.id);
  });

  it("refuses another action while a return is in progress", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "good\n") }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    for (let i = 0; i < 100; i++) writeFileSync(join(state.worktree, `hand-${i}.txt`), `${i}\n`);
    const first = manager.returnRun(state.id, "notes");
    const rejected = [manager.returnRun(state.id, "again"), manager.update(state.id), manager.merge(state.id), manager.discard(state.id)];
    assert.throws(() => manager.deliver(state.id), /busy with a return/);
    const results = await Promise.allSettled([first, ...rejected]);
    assert.equal(results[0]!.status, "fulfilled", results[0]!.status === "rejected" ? (results[0]!.reason as Error).message : "");
    for (const result of results.slice(1)) {
      assert.equal(result.status, "rejected");
      assert.match((result as PromiseRejectedResult).reason.message, /busy with a return/);
    }
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(state.history.filter((s) => s.type === "note").map((s) => s.notes), ["notes"]);
    assert.deepEqual(state.history.filter((s) => s.nodeId.startsWith("update")), [], "no update runner started");
    await manager.discard(state.id);
  });

  it("refuses to return while a failed update left a merge in progress", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "good\n") }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    writeFileSync(join(repo, "good.txt"), "main version\n");
    git(repo, "add", "good.txt");
    git(repo, "commit", "-qm", "main moved");
    const merge = spawnSync("git", ["merge", "main"], { cwd: state.worktree, encoding: "utf8" });
    assert.notEqual(merge.status, 0, "the merge conflicts");
    writeFileSync(join(state.worktree, "hand.txt"), "mine\n");
    assert.match(manager.returnBlocker(state.id)!, /unfinished merge.*resolve and commit.*or abort.*git merge --abort.*u/);
    await assert.rejects(manager.returnRun(state.id, "notes"), /unfinished merge/);
    assert.ok(existsSync(join(state.worktree, "hand.txt")), "the hand-made file is still there");
    assert.match(git(state.worktree, "status", "--porcelain"), /hand\.txt/);
    git(state.worktree, "merge", "--abort");
    assert.equal(manager.returnBlocker(state.id), undefined);
    await manager.discard(state.id);
  });

  it("commits changes made in the worktree by hand first and does not lose them", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, { implement: (_call, cwd) => writeFileSync(join(cwd, "good.txt"), "from agent\n") }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    writeFileSync(join(state.worktree, "hand.txt"), "mine\n");
    writeFileSync(join(state.worktree, "good.txt"), "changed by hand\n");
    await manager.returnRun(state.id, "look at my changes");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    const commit = git(state.worktree, "log", "--format=%H", "--grep", "changes before return", "-1");
    assert.match(commit, /^[0-9a-f]{40}$/);
    assert.equal(git(state.worktree, "show", `${commit}:hand.txt`), "mine");
    assert.equal(git(state.worktree, "show", `${commit}:good.txt`), "changed by hand");
    assert.equal(git(state.worktree, "status", "--porcelain"), "");
    await manager.discard(state.id);
  });

  it("can be returned more than once, shows each return with its notes, and returns again after a failure with earlier commits kept", async () => {
    const repo = makeRepo();
    const rec = { prompts: [] as PromptRecord[], sessions: [] as { nodeId: string; resume: string | undefined; resumed: boolean; token: string }[] };
    const manager = new RunManager({
      repo,
      executors: fakeExecutors(rec, {
          implement: (call, cwd) => {
            if (call === 4) rmSync(join(cwd, "good.txt"), { force: true });
            else writeFileSync(join(cwd, "good.txt"), `good ${call}\n`);
            writeFileSync(join(cwd, "round.txt"), `round ${call}\n`);
          },
      }),
    });
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(info.path, "Task", { task: "Task" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);

    await manager.returnRun(state.id, "notes one");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    await manager.returnRun(state.id, "notes two");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);
    await manager.returnRun(state.id, "break it");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "failed", "the returned run failed at the checks");

    // the commits of the rounds before are still there, round by round
    const commits = git(state.worktree, "log", "--format=%H", "--reverse", "--", "round.txt").split("\n").filter(Boolean);
    assert.ok(commits.length >= 4, `expected four round commits, got ${commits.length}`);
    assert.equal(git(state.worktree, "show", `${commits[0]}:round.txt`), "round 1");
    assert.equal(git(state.worktree, "show", `${commits[1]}:round.txt`), "round 2");
    assert.equal(git(state.worktree, "show", `${commits[2]}:round.txt`), "round 3");
    assert.equal(git(state.worktree, "show", `${commits[3]}:round.txt`), "round 4");

    await manager.returnRun(state.id, "fix the failure");
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "succeeded", state.error);

    const notes = state.history.filter((s) => s.type === "note");
    assert.deepEqual(notes.map((s) => s.notes), ["notes one", "notes two", "break it", "fix the failure"]);
    assert.deepEqual(notes.map((s) => s.visit), [1, 2, 3, 4]);
    // its details show each return with the notes
    for (let i = 0; i < state.history.length; i++) {
      const stage = state.history[i]!;
      if (stage.type !== "note") continue;
      const text = strip(renderDetail({ run: state, stageIndex: i, scroll: 0, unvisited: [], now: Date.now() }, 200, 50).join("\n"));
      assert.match(text, /Notes from you/);
      assert.ok(text.includes(stage.notes!), `stage details show "${stage.notes}"`);
      assert.match(strip(formatStage(stage, Date.now()).join("\n")), new RegExp(`notes: ${stage.notes!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    const log = strip(formatRunLog("app", runDetails(state), 60));
    for (const n of ["notes one", "notes two", "break it", "fix the failure"]) assert.ok(log.includes(`notes: ${n}`), log);
    await manager.discard(state.id);
  });

  it("gives a run with versions a fresh budget as long as its first one and keeps its versions", async () => {
    const MIN = 60_000;
    const source = `digraph T {
      graph [goal="g", budget="20m"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Implement", thread_id="impl", fidelity="full"]
      start -> implement -> exit
    }`;
    const { workflow, diagnostics } = loadWorkflowSource(source);
    assert.ok(workflow);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
    const state = createRunState({
      id: "r1",
      title: "Task",
      workflow: workflow!,
      workflowPath: "/tmp/wf.dot",
      repo: "/tmp/repo",
      repoName: "repo",
      worktree: "/tmp/repo-run-r1",
      branch: "run/r1",
      baseBranch: "main",
      inputs: {},
    });
    state.status = "succeeded";
    state.history = [
      { nodeId: "start", type: "start", label: "Start", visit: 1, status: "succeeded", startedAt: 0, endedAt: 0 },
      { nodeId: "implement", type: "agent", label: "Implement", visit: 1, status: "succeeded", startedAt: 0, endedAt: 10 * MIN, next: "exit" },
      { nodeId: "exit", type: "exit", label: "Exit", visit: 1, status: "succeeded", startedAt: 10 * MIN, endedAt: 10 * MIN },
    ];
    state.visits = { start: 1, implement: 1, exit: 1 };
    const versions = [{ n: 1, tag: "run/r1/v1", commit: "abc1234", nodeId: "implement", at: 1, elapsedMs: 10 * MIN }];
    state.versions = versions.map((v) => ({ ...v }));
    state.budgetMs = 20 * MIN;
    state.activeMs = 10 * MIN;
    state.stats = { tokens: 100, cost: 0.4 };
    state.createdAt = 0;
    state.finishedAt = 10 * MIN;
    state.threads = { impl: { resume: "/tmp/impl.jsonl", lastIndex: 1, stats: { tokens: 100, cost: 0.4 } } };

    let clock = 100 * MIN; // 90 minutes after it finished: waiting for the person does not count
    const prompts: { text: string; remaining: number | undefined }[] = [];
    const opened: LlmSessionOptions[] = [];
    const executors: Executors = {
      async openSession(options) {
        opened.push(options);
        return {
          resume: options.resume ?? "/tmp/new.jsonl",
          resumed: options.resume !== undefined,
          async prompt(text) {
            prompts.push({ text, remaining: remainingOf(state, clock) });
            assert.equal(remainingOf(state, clock), 20 * MIN, "a fresh budget as long as the first one");
            clock += 5 * MIN;
            options.onStats({ tokens: 150, cost: 0.6 });
            return { text: "done", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      runCommand: runShell,
    };
    const runner = new WorkflowRunner(workflow!, state, executors, { returnNotes: "slides twice", now: () => clock });
    assert.equal(runner.returning, true);
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.versions, versions, "its versions stay");
    assert.equal(opened[0]!.resume, "/tmp/impl.jsonl");
    assert.deepEqual(opened[0]!.used, { tokens: 100, cost: 0.4 });
    assert.match(prompts[0]!.text, /Time budget: 20 of 20 min left/);
    assert.match(prompts[0]!.text, /Published versions: v1/);
    assert.ok(prompts[0]!.text.includes("slides twice"));
    // 10 minutes before + 5 minutes after returning, not the 90 minutes it waited for the person
    assert.equal(final.activeMs, 15 * MIN);
    assert.equal(remainingOf(final, clock), 15 * MIN);
    assert.deepEqual(final.stats, { tokens: 150, cost: 0.6 });
  });
});

describe("the R dialog and the board's keys", () => {
  it("R opens the notes dialog, takes several lines and refuses empty notes", async () => {
    const ticket: Ticket = {
      id: "aoc/01",
      feature: "aoc",
      number: "01",
      title: "One",
      status: "ready-for-agent",
      blockedBy: [],
      openBlockers: [],
      state: "ready",
      criteria: { done: 0, total: 0 },
      path: ".scratch/aoc/issues/01-x.md",
      text: "",
      uncommitted: false,
      warnings: [],
    };
    const calls: { id: string; notes: string }[] = [];
    const run = {
      id: "r1",
      title: "run r1",
      status: "succeeded",
      repoName: "r",
      workflowName: "implement-ticket",
      workflowPath: "",
      worktree: "/tmp/wt-r1",
      branch: "run-r1",
      baseBranch: "main",
      inputs: { ticket: ticket.path },
      history: [],
      visits: {},
      context: {},
      stats: { tokens: 0, cost: 0 },
      createdAt: 0,
      updatedAt: 0,
      finishedAt: 1,
    } as unknown as RunState;
    const manager = {
      repo: "/tmp/r",
      models: { state: "unchecked" },
      list: () => [run],
      get: (id: string) => (id === run.id ? { state: run, log: [] } : undefined),
      listWorkflows: () => [],
      returnBlocker: () => undefined,
      returnRun: async (id: string, notes: string) => void calls.push({ id, notes }),
    } as unknown as Board;
    const backlog = { all: () => [ticket], get: () => undefined, refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} }, terminal: { rows: 40, columns: 120 }, demo: false, onQuit: () => {} });
    (app as unknown as { selectedId?: string }).selectedId = ticket.id;
    assert.match(strip(app.render(120).join("\n")), /R return/);
    app.handleInput("R");
    await waitFor(() => /Return run/.test(strip(app.render(120).join("\n"))));
    assert.match(strip(app.render(120).join("\n")), /Return run[\s\S]*what should be better/);
    // empty notes are refused and the dialog stays open
    app.handleInput("\x13");
    assert.match(strip(app.render(120).join("\n")), /Please write what should be better\./);
    assert.deepEqual(calls, []);
    // several lines: Enter makes a new line, ctrl+s sends
    for (const ch of "First line") app.handleInput(ch);
    app.handleInput("\r");
    for (const ch of "Second line") app.handleInput(ch);
    app.handleInput("\x13");
    await waitFor(() => calls.length === 1);
    assert.deepEqual(calls[0], { id: run.id, notes: "First line\nSecond line" });
  });

  it("shows the notes and the reason again when a return is refused after sending", async () => {
    const ticket: Ticket = {
      id: "aoc/01",
      feature: "aoc",
      number: "01",
      title: "One",
      status: "ready-for-agent",
      blockedBy: [],
      openBlockers: [],
      state: "ready",
      criteria: { done: 0, total: 0 },
      path: ".scratch/aoc/issues/01-x.md",
      text: "",
      uncommitted: false,
      warnings: [],
    };
    const calls: string[] = [];
    const run = {
      id: "r1",
      title: "run r1",
      status: "succeeded",
      repoName: "r",
      workflowName: "implement-ticket",
      workflowPath: "",
      worktree: "/tmp/wt-r1",
      branch: "run-r1",
      baseBranch: "main",
      inputs: { ticket: ticket.path },
      history: [],
      visits: {},
      context: {},
      stats: { tokens: 0, cost: 0 },
      createdAt: 0,
      updatedAt: 0,
      finishedAt: 1,
    } as unknown as RunState;
    const manager = {
      repo: "/tmp/r",
      models: { state: "unchecked" },
      list: () => [run],
      get: (id: string) => (id === run.id ? { state: run, log: [] } : undefined),
      listWorkflows: () => [],
      returnBlocker: () => undefined,
      returnRun: async (_id: string, notes: string) => {
        calls.push(notes);
        if (calls.length === 1) throw new Error("The run is busy with a return; wait until that is done and try again");
      },
    } as unknown as Board;
    const backlog = { all: () => [ticket], get: () => undefined, refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} }, terminal: { rows: 40, columns: 120 }, demo: false, onQuit: () => {} });
    (app as unknown as { selectedId?: string }).selectedId = ticket.id;
    app.handleInput("R");
    await waitFor(() => /Return run/.test(strip(app.render(120).join("\n"))));
    app.paste("First line\nSecond line");
    app.handleInput("\x13");
    await waitFor(() => /busy with a return/.test(strip(app.render(120).join("\n"))));
    const screen = strip(app.render(120).join("\n"));
    assert.match(screen, /Return run/);
    assert.match(screen, /First line[\s\S]*Second line/, "the notes are back");
    assert.match(screen, /busy with a return/, "the reason is shown");
    app.handleInput("\x13");
    await waitFor(() => calls.length === 2);
    assert.deepEqual(calls, ["First line\nSecond line", "First line\nSecond line"]);
  });

  it("pastes several lines into the notes dialog and keeps them", () => {
    let got = "";
    const dialog = new NotesDialog("Return run", "Message", (notes) => (got = notes), () => {});
    dialog.paste("line one\nline two");
    dialog.handleInput("\x13");
    assert.equal(got, "line one\nline two");
    const empty = new NotesDialog("Return run", "Message", () => assert.fail("must refuse"), () => {});
    empty.handleInput(" ");
    empty.handleInput("\x13");
    assert.match(strip(empty.render(80).join("\n")), /Please write what should be better\./);
  });

  it("fits long notes into the screen, scrolls with the cursor, and always shows the cursor and keys", () => {
    const dialog = new NotesDialog("Return run", "Send the run back with what should be better.", () => {}, () => {});
    const many = Array.from({ length: 40 }, (_, i) => `note line ${i + 1}`).join("\n");
    dialog.paste(many);
    const cursorLine = (lines: string[]) => strip(lines.find((l) => l.includes("\x1b[7m")) ?? "");
    let lines = dialog.render(80, 24);
    assert.ok(lines.length <= 24, `${lines.length} rows on a 24 row screen`);
    assert.match(strip(lines.join("\n")), /ctrl\+s return/);
    assert.match(cursorLine(lines), /note line 40/);

    // the terminal gets smaller with the cursor at the end
    lines = dialog.render(80, 10);
    assert.ok(lines.length <= 10, `${lines.length} rows on a 10 row screen`);
    assert.match(strip(lines.join("\n")), /ctrl\+s return/);
    assert.match(cursorLine(lines), /note line 40/);

    // move the cursor to the top: the view follows it, also when the terminal is small
    for (let i = 0; i < 39; i++) dialog.handleInput("\x1b[A");
    for (const height of [24, 12]) {
      lines = dialog.render(80, height);
      assert.ok(lines.length <= height, `${lines.length} rows on a ${height} row screen`);
      assert.match(strip(lines.join("\n")), /ctrl\+s return/);
      assert.match(cursorLine(lines), /note line 1/);
    }
  });

  it("pastes more than 120000 characters without overflowing the stack", () => {
    let got = "";
    const dialog = new NotesDialog("Return run", "Message", (notes) => (got = notes), () => {});
    const large = "x".repeat(130_000);
    assert.doesNotThrow(() => dialog.paste(large));
    const lines = dialog.render(80, 24);
    assert.ok(lines.length <= 24, `${lines.length} rows on a 24 row screen`);
    assert.match(strip(lines.join("\n")), /ctrl\+s return/);
    dialog.handleInput("\x13");
    assert.equal(got.length, 130_000);
  });

  it("wraps long lines and keeps the cursor visible at the end and on a space", () => {
    const dialog = new NotesDialog("Return run", "Send the run back with what should be better.", () => {}, () => {});
    const long = Array.from({ length: 20 }, (_, i) => `word${String(i + 1).padStart(2, "0")}`).join(" ");
    const cursorOf = (lines: string[]) => lines.find((l) => /\u001b\[7m(?!\u001b\[0m)/.test(l)) ?? "";
    dialog.paste(long);
    let lines = dialog.render(30, 10);
    assert.ok(lines.length <= 10, `${lines.length} rows on a 10 row screen`);
    assert.match(strip(lines.join("\n")), /ctrl\+s return/);
    assert.match(strip(cursorOf(lines)), /word20/, "the cursor at the end is visible and scrolled to");

    dialog.handleInput("\x1b[H");
    lines = dialog.render(30, 10);
    assert.match(strip(cursorOf(lines)), /word01/, "moving to the top brings the first line back");

    // onto a space before a word that wraps to the next line
    for (let i = 0; i < 20; i++) dialog.handleInput("\x1b[C");
    lines = dialog.render(30, 10);
    assert.ok(cursorOf(lines).includes("\u001b[7m \u001b[0m"), "a cursor on a space survives the wrap");
    assert.match(strip(lines.join("\n")), /ctrl\+s return/);
  });

  it("keeps the cursor at the top line and ignores other escape sequences", () => {
    let got = "";
    const dialog = new NotesDialog("Return run", "Message", (notes) => (got = notes), () => {});
    dialog.paste("ab\ncd");
    // Home to the start of the second line, Up to the first, Up again stays at the top;
    // mouse wheel/shift+up and PageUp are no text
    dialog.handleInput("\x1b[H");
    dialog.handleInput("\x1b[A");
    dialog.handleInput("\x1b[A");
    dialog.handleInput("\x1b[1;2A");
    dialog.handleInput("\x1b[5~");
    dialog.handleInput("X");
    const rendered = strip(dialog.render(80).join("\n"));
    assert.match(rendered, /Xab/);
    assert.match(rendered, /cd/);
    dialog.handleInput("\x13");
    assert.equal(got, "Xab\ncd");
    assert.doesNotMatch(got, /\[1;2A|\[5~/);
  });
});
